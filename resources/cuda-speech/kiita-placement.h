#pragma once

#include "speech.h"

namespace kiita {
inline int checks, generations;
inline bool verified;
// The strict checks rejected this audio, so the text comes from the model's normal repair.
inline bool rejected;
// The text still repeats itself after the repair.
inline bool looping;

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
    verified = rejected = looping = false;
}

inline void verify() {
    require(checks > 0 && verified && generations > 0 && (rejected || generations <= 2));
}
}
