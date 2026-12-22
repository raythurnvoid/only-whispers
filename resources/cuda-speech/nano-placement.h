#pragma once

#include "speech.h"

namespace nano {
inline ggml_backend_dev_t cuda;
inline int frontend, expected, audio, decoder;

// b13581 computes two F32 products per padded 2048-frame block.
// CUDA can reject these exact Fourier and mel transforms on Ampere and newer.
inline bool frontend_product(const ggml_tensor *t) {
    if (t->op != GGML_OP_MUL_MAT || ggml_prec_get_src(t, 1) != GGML_PREC_F32) return false;
    auto shape = [](const ggml_tensor *v, int x, int y) {
        return v->type == GGML_TYPE_F32 && v->ne[0] == x && v->ne[1] == y &&
               v->ne[2] == 1 && v->ne[3] == 1;
    };
    auto *a = t->src[0], *b = t->src[1];
    if (frontend % 2 == 0) {
        return shape(a, 512, 514) && shape(b, 512, 2048) && shape(t, 514, 2048) &&
               a->op == GGML_OP_NONE && b->op == GGML_OP_CONT;
    }
    return shape(a, 257, 2048) && shape(b, 257, 128) && shape(t, 2048, 128) &&
           a->op == GGML_OP_ADD && b->op == GGML_OP_NONE;
}

// Inspect scheduled buffers without asking the scheduler for tensor copies.
inline bool placement(ggml_tensor *t, bool ask, void *stage) {
    if (!ask) return true;
    // Both backends skip nodes without the compute flag.
    if (!(t->flags & GGML_TENSOR_FLAG_COMPUTE)) return false;
    if (t->op != GGML_OP_MUL_MAT && t->op != GGML_OP_MUL_MAT_ID &&
        t->op != GGML_OP_CONV_2D_DW && t->op != GGML_OP_SSM_CONV &&
        t->op != GGML_OP_FLASH_ATTN_EXT) return false;

    auto buf = t->buffer;
    require(buf);
    bool host = ggml_backend_buffer_is_host(buf);
    bool gpu = !host && ggml_backend_buft_get_device(ggml_backend_buffer_get_type(buf)) == cuda;
    if (frontend < expected) {
        require(stage == &audio && frontend_product(t));
        require(gpu || (host && !strcmp(ggml_backend_buffer_name(buf), "CPU") &&
                        !ggml_backend_dev_supports_op(cuda, t)));
        ++frontend;
    } else {
        require(gpu && (stage == &audio || audio > 0));
        ++*static_cast<int *>(stage);
    }
    return false;
}

inline void begin(size_t samples) {
    expected = 2 * (1 + samples / 160 / 2048);
    frontend = audio = decoder = 0;
}

inline void verify() {
    require(frontend == expected && audio > 0 && decoder > 0);
}
}
