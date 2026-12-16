import types
import unittest
import unittest.mock

import torch
import torch.nn as nn

import moss_loader

_OUT_DTYPES = (torch.float16, torch.float32, torch.bfloat16)


class MossLoaderDtypeTest(unittest.TestCase):
    def test_convrot_int8_linear_respects_out_dtype(self) -> None:
        qdata = torch.randint(-127, 127, (8, 16), dtype=torch.int8)
        scale = torch.tensor(0.05, dtype=torch.float32)
        bias = torch.ones(8, dtype=torch.float32)
        x = torch.randn(2, 16, dtype=torch.bfloat16)

        for convrot in (False, True):
            for out_dtype in _OUT_DTYPES:
                with self.subTest(convrot=convrot, out_dtype=out_dtype):
                    layer = moss_loader.ConvRotInt8Linear(
                        qdata,
                        scale,
                        bias,
                        convrot=convrot,
                        group_size=16,
                        out_dtype=out_dtype,
                    )
                    out = layer(x)
                    self.assertEqual(out.shape, (2, 8))
                    self.assertEqual(out.dtype, out_dtype)

    def test_convrot_int8_embedding_respects_out_dtype(self) -> None:
        qdata = torch.randint(-127, 127, (12, 16), dtype=torch.int8)
        scale = torch.tensor(0.05, dtype=torch.float32)
        indices = torch.tensor([[0, 3, 7]])

        for convrot in (False, True):
            for out_dtype in _OUT_DTYPES:
                with self.subTest(convrot=convrot, out_dtype=out_dtype):
                    layer = moss_loader.ConvRotInt8Embedding(
                        qdata,
                        scale,
                        convrot=convrot,
                        group_size=16,
                        out_dtype=out_dtype,
                    )
                    out = layer(indices)
                    self.assertEqual(out.shape, (1, 3, 16))
                    self.assertEqual(out.dtype, out_dtype)

    def test_compile_transformer_blocks_wraps_every_layer(self) -> None:
        layers = [nn.Linear(4, 4), nn.Linear(4, 4)]
        pipe = types.SimpleNamespace(transformer=types.SimpleNamespace(layers=layers))

        with unittest.mock.patch.object(torch, "compile", side_effect=lambda mod, **_kw: ("compiled", mod)) as compile_mock:
            count = moss_loader.compile_transformer_blocks(pipe)

        self.assertEqual(count, 2)
        self.assertEqual(compile_mock.call_count, 2)
        self.assertEqual(layers[0][0], "compiled")
        self.assertEqual(layers[1][0], "compiled")


if __name__ == "__main__":
    unittest.main()
