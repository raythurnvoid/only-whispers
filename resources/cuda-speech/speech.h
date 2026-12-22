#pragma once

#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <filesystem>
#include <mutex>
#include <string>
#include <thread>
#include <vector>
#include "ggml-backend.h"

inline void require(bool ok) {
    if (!ok) std::exit(2);
}

inline std::string model_path(const wchar_t *arg) {
    std::filesystem::path path(arg);
    require(path.is_absolute());
    return path.u8string();
}

inline ggml_backend_dev_t load_cuda() {
    SetErrorMode(SEM_NOGPFAULTERRORBOX | SEM_FAILCRITICALERRORS);
    require(SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32));
    auto reg = ggml_backend_load("ggml-cuda.dll");
    auto cuda = ggml_backend_dev_by_name("CUDA0");
    require(reg && cuda && ggml_backend_dev_backend_reg(cuda) == reg &&
            ggml_backend_dev_type(cuda) == GGML_BACKEND_DEVICE_TYPE_GPU &&
            !strcmp(ggml_backend_reg_name(reg), "CUDA"));

    // GGML scores the CPU features before backend init. Also check Windows AVX support.
    if (!IsProcessorFeaturePresent(PF_AVX2_INSTRUCTIONS_AVAILABLE) ||
        !ggml_backend_load("ggml-cpu-alderlake.dll")) {
        require(ggml_backend_load("ggml-cpu-x64.dll"));
    }
    return cuda;
}

// A final request sets this, so a draft that still runs ends before its next graph.
inline std::atomic<bool> stop;

struct request {
    std::vector<float> pcm;
    std::string terms;
    bool draft, skip = false;
};

struct reply {
    bool ok; // false: the strict checks rejected this audio. The text may be empty.
    std::string text;
};

// Every request gets one line, in order: OUT, FAIL or STOP (a draft that ended early).
// Bit 31 of the second number marks a draft.
template<class Transcribe>
void serve(Transcribe transcribe) {
    require(_setmode(_fileno(stdin), _O_BINARY) != -1);
    require(_setmode(_fileno(stdout), _O_BINARY) != -1);
    require(fputs("READY\n", stdout) >= 0 && fflush(stdout) == 0);

    std::mutex mutex;
    std::condition_variable wake;
    std::deque<request> queue;
    bool drafting = false, ended = false;
    auto end_drafts = [&] {
        for (auto &waiting : queue) waiting.skip = waiting.skip || waiting.draft;
        if (drafting) stop = true;
    };
    std::thread reader([&] {
        for (;;) {
            uint32_t header[2];
            size_t bytes = fread(header, 1, sizeof(header), stdin);
            if (!bytes && feof(stdin) && !ferror(stdin)) {
                std::lock_guard<std::mutex> lock(mutex);
                ended = true;
                end_drafts();
                wake.notify_one();
                return;
            }
            require(bytes == sizeof(header));
            uint32_t count = header[0], size = header[1] & 0x7fffffff;
            require(count > 0 && count < 480000);
            request next{std::vector<float>(count), std::string(size, '\0'), header[1] >> 31 != 0};
            require(fread(next.terms.data(), 1, size, stdin) == size);
            require(fread(next.pcm.data(), sizeof(float), count, stdin) == count);
            std::lock_guard<std::mutex> lock(mutex);
            if (!next.draft) end_drafts();
            queue.push_back(std::move(next));
            wake.notify_one();
        }
    });
    for (;;) {
        request next;
        {
            std::unique_lock<std::mutex> lock(mutex);
            drafting = false;
            wake.wait(lock, [&] { return ended || !queue.empty(); });
            if (queue.empty()) break;
            next = std::move(queue.front());
            queue.pop_front();
            drafting = next.draft && !next.skip;
            stop = false;
        }
        std::string line = "STOP";
        if (!next.skip) {
            auto [ok, text] = transcribe(next.pcm, next.terms);
            if (!stop) {
                static constexpr char hex[] = "0123456789abcdef";
                line = ok ? "OUT " : "FAIL ";
                for (unsigned char byte : text) {
                    line += hex[byte >> 4];
                    line += hex[byte & 15];
                }
            }
        }
        line += '\n';
        require(fwrite(line.data(), 1, line.size(), stdout) == line.size() && fflush(stdout) == 0);
    }
    reader.join();
}
