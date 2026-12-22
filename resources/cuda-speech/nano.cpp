#include "nano-placement.h"
#include "mtmd-helper.h"
#include <algorithm>
#include <atomic>

static std::atomic<bool> layers, kv, projector;

static void log_line(ggml_log_level, const char *msg, void *) {
    if (strstr(msg, "offloaded 5/5 layers to GPU")) layers = true;
    if (strstr(msg, "CUDA0 KV buffer size")) kv = true;
    if (strstr(msg, "mtmd_backends: using CUDA0 backend")) projector = true;
}

int wmain(int argc, wchar_t **argv) {
    require(argc == 3);
    auto decoder_path = model_path(argv[1]);
    auto audio_path = model_path(argv[2]);
    nano::cuda = load_cuda();
    require(llama_supports_gpu_offload());
    llama_log_set(log_line, nullptr);
    mtmd_log_set(log_line, nullptr);
    llama_backend_init();

    ggml_backend_dev_t devices[] = {nano::cuda, nullptr};
    auto mp = llama_model_default_params();
    mp.devices = devices;
    mp.split_mode = LLAMA_SPLIT_MODE_NONE;
    mp.main_gpu = 0;
    mp.n_gpu_layers = -1;
    auto model = llama_model_load_from_file(decoder_path.c_str(), mp);
    require(model && llama_model_has_encoder(model) && llama_model_has_decoder(model));
    char arch[128] = {};
    require(llama_model_meta_val_str(model, "general.architecture", arch, sizeof(arch)) > 0 &&
            !strcmp(arch, "cohere_asr_v2"));

    auto cp = llama_context_default_params();
    cp.n_ctx = cp.n_batch = cp.n_ubatch = 1024;
    cp.n_threads = cp.n_threads_batch = 2;
    cp.offload_kqv = cp.op_offload = true;
    cp.cb_eval = nano::placement;
    cp.cb_eval_user_data = &nano::decoder;
    auto ctx = llama_init_from_model(model, cp);
    require(ctx);

    auto ap = mtmd_context_params_default();
    ap.device = nano::cuda;
    ap.use_gpu = true;
    ap.cb_eval = nano::placement;
    ap.cb_eval_user_data = &nano::audio;
    ap.warmup = false;
    ap.n_threads = 2;
    auto audio = mtmd_init_from_file(audio_path.c_str(), model, ap);
    require(audio && mtmd_support_audio(audio) && mtmd_get_audio_sample_rate(audio) == 16000);
    require(layers && kv && projector);

    // The decoder start token comes before the five Clean English template tokens.
    auto vocab = llama_model_get_vocab(model);
    const std::string prompt = "<|startofcontext|><|startoftranscript|><|pnc|><|clean|><|en|>";
    llama_token expected[6] = {llama_model_decoder_start_token(model)};
    require(llama_tokenize(vocab, prompt.c_str(), (int)prompt.size(), expected + 1, 5, false, true) == 5);
    const llama_token official[] = {13764, 7, 4, 5, 222, 62};
    require(std::equal(expected, expected + 6, official));

    serve(false, [&](const std::vector<float> &pcm, const std::string &) {
        nano::begin(pcm.size());
        llama_memory_clear(llama_get_memory(ctx), true);
        auto bitmap = mtmd_bitmap_init_from_audio(pcm.size(), pcm.data());
        auto chunks = mtmd_input_chunks_init();
        const std::string input = mtmd_default_marker() + prompt;
        mtmd_input_text txt = {input.c_str(), input.size(), true, true};
        require(bitmap && chunks && mtmd_tokenize(audio, chunks, &txt, &bitmap, 1) == 0);
        require(mtmd_input_chunks_size(chunks) == 2 &&
                mtmd_input_chunk_get_type(mtmd_input_chunks_get(chunks, 0)) == MTMD_INPUT_CHUNK_TYPE_AUDIO);
        size_t nt = 0;
        auto ids = mtmd_input_chunk_get_tokens_text(mtmd_input_chunks_get(chunks, 1), &nt);
        require(nt == 6 && std::equal(ids, ids + nt, expected));
        llama_pos past = 0;
        require(mtmd_helper_eval_chunks(audio, ctx, chunks, 0, 0, 1024, true, &past) == 0 && past == 6);
        nano::verify();

        std::string text;
        auto sampler = llama_sampler_init_greedy();
        for (int produced = 0; ; ++produced) {
            auto token = llama_sampler_sample(sampler, ctx, -1);
            if (llama_vocab_is_eog(vocab, token)) break;
            require(produced < 511);
            char piece[2048];
            int len = llama_token_to_piece(vocab, token, piece, sizeof(piece), 0, false);
            require(len >= 0);
            text.append(piece, len);
            require(llama_decode(ctx, llama_batch_get_one(&token, 1)) == 0);
        }
        llama_sampler_free(sampler);
        mtmd_input_chunks_free(chunks);
        mtmd_bitmap_free(bitmap);
        nano::verify();
        return text;
    });
    mtmd_free(audio);
    llama_free(ctx);
    llama_model_free(model);
    llama_backend_free();
    return 0;
}
