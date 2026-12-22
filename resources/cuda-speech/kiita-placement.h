#pragma once

#include "speech.h"

namespace kiita {
inline int checks, generations;
inline bool verified;
// The strict checks rejected this audio, so the text comes from the model's normal repair.
inline bool rejected;
// The text still repeats itself after the repair.
inline bool looping;
// The Dictionary check writes the text a second time. On a busy card this can
// take seconds, so it gets 1 s after the first text. Then the first text stays.
inline std::chrono::steady_clock::time_point deadline;
inline bool cut;

inline void limit_check() {
    deadline = std::chrono::steady_clock::now() + std::chrono::seconds(1);
}

inline bool late() {
    return cut = cut || std::chrono::steady_clock::now() > deadline;
}

inline void placement(ggml_backend_sched_t sched, ggml_cgraph *graph, ggml_backend_t gpu, bool check) {
    for (int i = 0; i < ggml_graph_n_nodes(graph); ++i) {
        auto node = ggml_graph_node(graph, i);
        if (node->op == GGML_OP_NONE || node->op == GGML_OP_VIEW || node->op == GGML_OP_RESHAPE ||
            node->op == GGML_OP_PERMUTE || node->op == GGML_OP_TRANSPOSE) continue;
        require(ggml_backend_supports_op(gpu, node));
        if (check) {
            require(ggml_backend_sched_get_tensor_backend(sched, node) == gpu);
            ++checks;
        } else {
            ggml_backend_sched_set_tensor_backend(sched, node, gpu);
        }
    }
}

inline void begin() {
    checks = generations = 0;
    verified = rejected = looping = cut = false;
    deadline = std::chrono::steady_clock::time_point::max();
}

inline void verify() {
    require(checks > 0 && verified && generations > 0 && (rejected || generations <= 2));
}
}
