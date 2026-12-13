# /// script
# requires-python = ">=3.12"
# dependencies = ["numpy==2.5.5", "onnx==1.23.2"]
# ///
"""Convert Lumonopolis/lipsync-2d (Apache-2.0) to the Torch weights used by lipsync.js.

Download https://huggingface.co/Lumonopolis/lipsync-2d/resolve/ab2160dd6fbb0886c6adee1d1fae6ef0d524ca8f/onnx/lipsync_student_offline_fp32.onnx
Run uv run --python 3.12 colab/prepare_lipsync.py lipsync_student_offline_fp32.onnx lipsync.npz
"""

import argparse
import hashlib
import io
from pathlib import Path

import numpy as np
import onnx

SOURCE_SHA256 = "68d62f6a738ec41ce09b5caeed7fe947ef01bc45d328641f696266c22a38952f"
OUTPUT_SHA256 = "39cc671e9c89d3faa22ec446e42a53e1c71b4c27343b3599609c797b3455717b"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    raw = args.source.read_bytes()
    if hashlib.sha256(raw).hexdigest() != SOURCE_SHA256:
        parser.error("Expected the pinned offline FP32 model")

    graph = onnx.load_model_from_string(raw).graph
    weights = {t.name: onnx.numpy_helper.to_array(t) for t in graph.initializer}
    # Restore named linear weights in Torch order and keep only the mouth curves head.
    for node in graph.node:
        if node.op_type == "MatMul":
            layer = node.output[0].removesuffix("/MatMul_output_0").strip("/").replace("/", ".")
            weights[layer + ".weight"] = weights.pop(node.input[1]).T.copy()
    weights = {k: v for k, v in weights.items() if not k.startswith(("viseme15_head", "rhubarb9_head"))}
    weights["stem_conv.weight"] = weights["stem_conv.weight"].transpose(0, 2, 1).reshape(288, 160)
    for key in weights:
        if key.endswith("dwconv.weight"):
            weights[key] = weights[key].reshape(288, 5)

    archive = io.BytesIO()
    np.savez(archive, **weights)
    if hashlib.sha256(archive.getbuffer()).hexdigest() != OUTPUT_SHA256:
        parser.error("Converted weights differ from the reference archive")
    try:
        with args.destination.open("xb") as output:
            output.write(archive.getbuffer())
    except FileExistsError:
        parser.error("Refusing to overwrite the destination")


if __name__ == "__main__":
    main()
