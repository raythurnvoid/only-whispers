// The workflow includes the helper's fieldBounds function before these checks.
func sample(_ position: Int, _ length: Int = 0, _ count: Int = 5) -> (CFRange, Int) {
    (CFRange(location: position, length: length), count)
}

func verify(_ label: String, _ expected: Int?, _ inputs: (CFRange, Int)...) {
    var values = inputs
    let result = fieldBounds { values.isEmpty ? nil : values.removeFirst() }
    guard result?.0.location == expected && values.isEmpty else {
        print("FAILED", label)
        exit(1)
    }
}

verify("confirmed end", 5, sample(6), sample(5))
verify("new count", 6, sample(6), sample(6, 0, 6))
verify("past end twice", nil, sample(6), sample(6))
verify("moved to middle", nil, sample(6), sample(1))
verify("changed to selection", nil, sample(6), sample(4, 1))
verify("failed retry", nil, sample(6))
verify("missing caret", nil, sample(-1))
verify("oversized selection", nil, sample(4, 2))
verify("invalid selection past end", nil, sample(6, 2))
verify("valid selection", 1, sample(1, 2))
verify("empty", 0, sample(0, 0, 0))
verify("normal end", 5, sample(5))
