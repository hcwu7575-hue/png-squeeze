# PNG Squeeze

This Node.js encoder recompresses stored RGBA8 screenshots. It preserves all four channels, including the RGB values under zero alpha.

Run the entry with Node 22.18 or newer.

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png` for each case. To use local directories, set `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR`.

The encoder tests lossless colour reductions and PNG row filters, then builds a DEFLATE stream using a bounded LZ77 match search and dynamic Huffman blocks. It compares candidates by their byte size. Each image has its own search state and a fixed number of refinement passes.
