// No runtime DLLs or models. Exercise the real guards with fake GGML devices.
#include "nano-placement.h"
#include "kiita-placement.h"

static auto host = reinterpret_cast<ggml_backend_buffer_t>(1);
static auto device = reinterpret_cast<ggml_backend_buffer_t>(2);
static auto gpu = reinterpret_cast<ggml_backend_t>(3);
static ggml_backend_t assigned;
static ggml_tensor node;
static bool supported = true;

ggml_backend_dev_t ggml_backend_buft_get_device(ggml_backend_buffer_type_t) { return nano::cuda; }
ggml_backend_buffer_type_t ggml_backend_buffer_get_type(ggml_backend_buffer_t) { return nullptr; }
bool ggml_backend_buffer_is_host(ggml_backend_buffer_t buf) { return buf == host; }
const char *ggml_backend_buffer_name(ggml_backend_buffer_t) { return "CPU"; }
bool ggml_backend_dev_supports_op(ggml_backend_dev_t, const ggml_tensor *) { return false; }
ggml_prec ggml_prec_get_src(const ggml_tensor *, int) { return GGML_PREC_F32; }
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
    if (mode == "pipe" || mode == "nano") {
        require(model_path(L"C:\\测试\\🎧.gguf") == "C:\\测试\\🎧.gguf");
        serve(mode == "pipe", [](const std::vector<float> &pcm, const std::string &terms) {
            require(pcm.front() == 0.25f && pcm.back() == 0.25f);
            return terms;
        });
        return 0;
    }

    ggml_tensor a = {}, b = {};
    node.src[0] = &a;
    node.src[1] = &b;
    node.flags = GGML_TENSOR_FLAG_COMPUTE;
    node.op = GGML_OP_MUL_MAT;
    for (auto v : {&a, &b, &node}) v->ne[2] = v->ne[3] = 1;
    auto product = [&](int k, int rows, int cols, ggml_op left, ggml_op right) {
        a.op = left;
        b.op = right;
        a.ne[0] = b.ne[0] = k;
        a.ne[1] = node.ne[0] = rows;
        b.ne[1] = node.ne[1] = cols;
        node.buffer = host;
        nano::placement(&node, true, &nano::audio);
    };

    nano::cuda = reinterpret_cast<ggml_backend_dev_t>(4);
    nano::begin(479999);
    for (int block = 0; block < 2; ++block) {
        if (mode != "order") product(512, 514, 2048, GGML_OP_NONE, GGML_OP_CONT);
        product(257, 2048, 128, GGML_OP_ADD, GGML_OP_NONE);
    }
    node.buffer = mode == "audio" ? host : device;
    nano::placement(&node, true, &nano::audio);
    node.buffer = mode == "decoder" ? host : device;
    if (mode != "missing") nano::placement(&node, true, &nano::decoder);
    nano::verify();

    kiita::begin();
    supported = mode != "unsupported";
    kiita::placement(nullptr, nullptr, gpu, false);
    if (mode == "reassigned") assigned = nullptr;
    kiita::placement(nullptr, nullptr, gpu, true);
    kiita::generations = 2;
    kiita::verified = mode != "unverified";
    kiita::verify();
    return 0;
}
