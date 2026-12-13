// Lumonopolis/lipsync-2d (Apache-2.0), offline FP32, ab2160dd6fbb0886c6adee1d1fae6ef0d524ca8f.
// The converted weights omit the two classifier heads and store linear layers output-first.
export const inference = String.raw`
@torch.inference_mode()
def infer(mel):
    """Jaw opening, lip rounding and closure, checked against offline_fp32.onnx.

    >>> y = infer(weights["stem_conv.bias"].new_zeros(8, 80))
    >>> assert y.shape == (4, 3) and torch.allclose(y[0], y.new_tensor([.147004, .045316, .733917]), atol=1e-4)
    """
    def params(name):
        return weights[name + ".weight"], weights[name + ".bias"]

    def norm(x, name):
        return F.layer_norm(x, (288,), *params(name), eps=1e-6)

    # Pair 10 ms frames, retaining the original four-frame right padding for lookahead.
    frames = mel.size(0) // 2
    pairs = F.pad(mel, (0, 0, 0, 4))[:2 * frames + 4].reshape(-1, 160)
    x = F.gelu(norm(F.linear(pairs, *params("stem_conv")), "stem_norm"))
    for i, dilation in enumerate((1, 2, 4, 8, 16) * 2):
        block = f"blocks.{i}."
        # Five causal depthwise taps. Keep time-major layout for the dense layers.
        taps = F.pad(x, (0, 0, 4 * dilation, 0)).unfold(0, 4 * dilation + 1, 1)
        kernel, bias = params(block + "dwconv")
        y = (taps[..., ::dilation] * kernel).sum(-1) + bias
        y = F.gelu(F.linear(norm(y, block + "norm"), *params(block + "pwconv1")))
        x = x + F.linear(y, *params(block + "pwconv2")) * weights[block + "gamma"]
    return torch.sigmoid(F.linear(norm(x[2:], "out_norm"), *params("mouth_curves_head")))
`
