## 3D Generation

Generate 3D models from text prompts and images via a simple GET request.
Returns glTF Binary in GLB format by default. Depending on the model, certain
models ignore text inputs. Any text prompt passed to the Trellis 2/Asset Harvester family will
be ignored; only the image URL is used.

https://gen.pollinations.ai/3d/no_prompt_for_trellis_needed?model=microsoft%2Ftrellis-2&resolution=low&key=YOUR_KEY_HERE&image=IMAGE_URL_HERE

**Available models:** {{3D_MODELS}}

The default model, `microsoft/trellis-2`, supports low, medium and high resolution.
All 3D models except the two free Sandflow options require a paid balance.
A Quest-only account receives HTTP 402 on Trellis 2.
Check `/3d/models` for current pricing and input requirements.

### Sandflow

Each account can start one generation per minute and run one at a time on each free Sandflow model.
Across all Sandflow models, each account can start two generations per minute and run two at once.
Shared capacity may also return HTTP 429.

- `sandflow/dust-v1-9b` and `sandflow/sand3d-instant-v1` are free. A single reference image replaces the prompt.
- `sandflow/sand3d-instant-v1:paid` requires text and supports up to four reference images.
- `sandflow/sand3d-object-v1` accepts text or up to four images. Generation can take several minutes.

Both paid models charge the paid balance based on actual usage. Set `effort` to `low`, `high` or `max` in the GET query or POST body. Instant defaults to `low` and Object to `high`.

```http
GET /3d/desk%20lamp?model=sandflow%2Fdust-v1-9b
Authorization: Bearer YOUR_KEY_HERE
```

```http
POST /3d/desk%20lamp
Authorization: Bearer YOUR_KEY_HERE
Content-Type: application/json

{"model":"sandflow/sand3d-object-v1","effort":"low"}
```

### IP3D v1.0 Pro

`inferenceport-ai/ip3d-v1.0-pro` requires a text prompt and accepts up to four optional PNG or JPEG reference image URLs. It returns a textured GLB.
Set `resolution` to `medium`, `ultra`, `high`; `high` is the default.
See `/3d/models` for tier prices and the per-reference-image charge.

### NVIDIA Asset Harvester

`nvidia/asset-harvester` generates 3D Gaussian Splat
models in PLY format. Unlike other 3D models that return GLB, Asset Harvester
returns raw PLY binary suitable for real-time rendering in Gaussian Splat
viewers (e.g. SuperSplat, Three.js with Gaussian PLY loader).
