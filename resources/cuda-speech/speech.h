#pragma once

#include <windows.h>
#include <fcntl.h>
#include <io.h>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <string>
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

template<class Transcribe>
void serve(bool accepts_terms, Transcribe transcribe) {
    require(_setmode(_fileno(stdin), _O_BINARY) != -1);
    require(_setmode(_fileno(stdout), _O_BINARY) != -1);
    require(fputs("READY\n", stdout) >= 0 && fflush(stdout) == 0);
    for (;;) {
        uint32_t header[2];
        size_t bytes = fread(header, 1, sizeof(header), stdin);
        if (!bytes && feof(stdin) && !ferror(stdin)) return;
        require(bytes == sizeof(header));
        auto [count, size] = header;
        require(count > 0 && count < 480000 && (accepts_terms || !size));
        std::string terms(size, '\0');
        std::vector<float> pcm(count);
        require(fread(terms.data(), 1, size, stdin) == size);
        require(fread(pcm.data(), sizeof(float), count, stdin) == count);

        std::string text = transcribe(pcm, terms);
        static constexpr char hex[] = "0123456789abcdef";
        std::string line = "OUT ";
        for (unsigned char byte : text) {
            line += hex[byte >> 4];
            line += hex[byte & 15];
        }
        line += '\n';
        require(fwrite(line.data(), 1, line.size(), stdout) == line.size() && fflush(stdout) == 0);
    }
}
