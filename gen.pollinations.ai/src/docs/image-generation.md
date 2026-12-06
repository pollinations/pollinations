## Image Generation

Generate images from text prompts via a simple GET request. Returns JPEG, PNG, or SVG depending on the selected model. A cached image may be fetched without a key; a cache miss needs one, as a `key` query parameter in the URL or an `Authorization: Bearer` header from code.

```
https://gen.pollinations.ai/image/a%20cat%20in%20orbit?model=black-forest-labs/flux.1-schnell&key=YOUR_API_KEY
```

**Available models:** {{IMAGE_MODELS}}

### Community image models

Community image models use a `community/owner/model` id and support generation through `/image/{prompt}` and `/v1/images/generations`. The registration test adds image input and `/v1/images/edits` metadata when the registrant's edit endpoint succeeds. OpenAI-compatible responses default to `b64_json`; set `response_format: "url"` for a stored media URL. See `/image/models` for the live model list and supported endpoints.
