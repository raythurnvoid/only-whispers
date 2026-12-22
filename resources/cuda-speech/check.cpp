// No runtime DLLs or models. Exercise the real guards with fake GGML devices.
#include "kiita-placement.h"

static auto gpu = reinterpret_cast<ggml_backend_t>(3);
static ggml_backend_t assigned;
static ggml_tensor node;
static bool supported = true;

int ggml_graph_n_nodes(ggml_cgraph *) { return 1; }
ggml_tensor *ggml_graph_node(ggml_cgraph *, int) { return &node; }
bool ggml_backend_supports_op(ggml_backend_t, const ggml_tensor *) { return supported; }
void ggml_backend_sched_set_tensor_backend(ggml_backend_sched_t, ggml_tensor *, ggml_backend_t b) {
    assigned = b;
}
ggml_backend_t ggml_backend_sched_get_tensor_backend(ggml_backend_sched_t, ggml_tensor *) {
    return assigned;
}

int main(int argc, char **argv) {
    require(argc == 2);
    std::string mode = argv[1];
    if (mode == "pipe") {
        require(model_path(L"C:\\测试\\🎧.gguf") == "C:\\测试\\🎧.gguf");
        serve([](const std::vector<float> &pcm, const std::string &terms) -> reply {
            require(pcm.front() == 0.25f && pcm.back() == 0.25f);
            // Runs until a final request or the end of the input stops it.
            while (terms == "long" && !stop) Sleep(1);
            return {terms != "rejected", terms};
        });
        return 0;
    }

    node.op = GGML_OP_MUL_MAT;
    kiita::deadline = {};
    require(kiita::late());
    kiita::begin();
    require(!kiita::late());
    kiita::limit_check();
    require(!kiita::late());
    supported = mode != "unsupported";
    kiita::placement(nullptr, nullptr, gpu, false);
    if (mode == "reassigned") assigned = nullptr;
    kiita::placement(nullptr, nullptr, gpu, true);
    kiita::generations = mode == "repaired" || mode == "generations" ? 3 : 2;
    kiita::rejected = mode == "repaired";
    kiita::verified = mode != "unverified";
    kiita::verify();
    return 0;
}
