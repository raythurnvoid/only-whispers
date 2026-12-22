#include "kiita-placement.h"
#include "cohere_v2.h"

static cohere_v2_spotter *make_spotter(cohere_v2_context *ctx, std::string snapshot) {
    require(snapshot.find_first_of("\r\0", 0, 2) == std::string::npos);
    std::vector<cohere_v2_spotter_term> terms;
    if (!snapshot.empty()) {
        char *term = snapshot.data();
        for (;;) {
            char *end = strchr(term, '\n');
            if (end) *end = '\0';
            require(*term);
            terms.push_back({term, term, COHERE_V2_TIER_LIBRARY, 1.0f, 0});
            if (!end) break;
            term = end + 1;
        }
    }

    // Strict settings from the pinned Kiita CLI. Only the prompt is limited.
    auto sp = cohere_v2_spotter_default_params();
    sp.stage_a_min_mean_logp = -9.0f;
    sp.stage_a_top_k = 250;
    sp.use_max_shifted_logits = false;
    sp.min_llr_per_label = -3.6f;
    sp.stage_b_top_k = 16;
    sp.use_boundary_head = true;
    sp.boundary_weight = 0.05f;
    sp.auto_prompt = true;
    sp.keep_core_always_active = false;
    sp.max_always_active_core = 0;
    sp.max_prompt_terms = 8;
    sp.max_prompt_tokens = 128;
    sp.include_aliases_in_prompt = false;
    sp.include_localized_in_prompt = true;
    sp.index_lowercase_variant = true;
    sp.index_non_orthographic_aliases = false;
    sp.max_internal_blank_frames = 6;
    sp.max_span_frames_per_label = 4.0f;
    sp.max_occurrences_per_term = 3;
    sp.wb_window_mel_frames = 12;
    sp.verified_precision = true;
    sp.verified_max_prompt_terms = 8;
    sp.verified_max_prompt_tokens = 128;
    sp.verified_time_overlap_pad_s = 0.45f;
    auto spotter = cohere_v2_spotter_create(ctx, terms.data(), (int)terms.size(), "en", sp);
    require(spotter && cohere_v2_spotter_num_terms(spotter) == (int)terms.size());
    return spotter;
}

int wmain(int argc, wchar_t **argv) {
    require(argc == 2);
    auto path = model_path(argv[1]);
    // On a busy PC, Windows ran this hidden program on small, slow cores. Kiita only works when it gets
    // audio, so ask for a faster start on a full-speed core. If Windows refuses, Kiita still works.
    SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);
    PROCESS_POWER_THROTTLING_STATE full_speed{PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                                              PROCESS_POWER_THROTTLING_EXECUTION_SPEED, 0};
    SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottling, &full_speed, sizeof(full_speed));
    // The fork's optional trace includes dictionary matches.
    require(_putenv_s("CRISPASR_COHERE_V2_VERIFIED_TRACE", "") == 0);
    load_cuda();
    auto params = cohere_v2_context_default_params();
    params.use_gpu = true;
    params.n_threads = 2;
    params.verbosity = 0;
    params.beam_size = 1;
    params.word_timestamps = false;
    auto ctx = cohere_v2_init_from_file(path.c_str(), params);
    require(ctx && cohere_v2_has_rec_ctc(ctx));
    require(cohere_v2_set_verified_preset(ctx, COHERE_V2_VERIFIED_STRICT));

    std::string previous;
    cohere_v2_spotter *spotter = nullptr;
    auto transcribe = [&](const std::vector<float> &pcm, const std::string &snapshot) -> reply {
        if (!spotter || previous != snapshot) {
            auto next = make_spotter(ctx, snapshot);
            cohere_v2_set_spotter(ctx, next);
            cohere_v2_spotter_free(spotter);
            spotter = next;
            previous = snapshot;
        }
        kiita::begin();
        auto result = cohere_v2_transcribe_ex(ctx, pcm.data(), (int)pcm.size(), "en", "clean");
        if (stop) {
            cohere_v2_result_free(result);
            return {};
        }
        require(result && result->text);
        kiita::verify();
        std::string text = kiita::looping ? "" : result->text;
        cohere_v2_result_free(result);
        return {!kiita::rejected, text};
    };
    // Some cards compile the CUDA code on first use. Do it before a dictation waits.
    transcribe(std::vector<float>(16000), "");
    serve(transcribe);
    cohere_v2_free(ctx);
    cohere_v2_spotter_free(spotter);
    return 0;
}
