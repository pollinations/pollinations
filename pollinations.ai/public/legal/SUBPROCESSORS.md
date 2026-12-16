# Service Providers

**Last updated: 2026-12-16**

These providers process personal data for us. Some process it outside the EEA, including in the United States; see the [Privacy Policy](/privacy) for transfer safeguards.

## Infrastructure and tools

| Provider | Purpose |
| --- | --- |
| Cloudflare | Dashboard and API hosting, account data storage, media storage and caching, tool containers, and account email delivery |
| Microsoft Azure | Managed PostgreSQL in Sweden for Open WebUI accounts, chats, and document search data |
| Tinybird | Usage and billing analytics, recent generated-file records for the personal Media library |
| Stripe | Payments, invoices, and payment fraud prevention through Stripe Radar |
| Google Workspace | Support email |
| E2B | Isolated sandboxes for running code |
| Exa | Web search |
| Composio | Connected-account tools |

## Model providers

Your request may reach the provider of your selected model and any fallback providers. When you request safety checks or a model requires them, Amazon Bedrock may process your prompt for those checks. OpenRouter, Vercel AI Gateway, and InferencePort pass requests on to the model's host.

Alibaba Cloud, Amazon Bedrock, Anthropic, AssemblyAI, DeepInfra, ElevenLabs, fal.ai, Fireworks AI, Google, Inception Labs, InferencePort, Microsoft Azure, Mistral AI, Novita AI, OpenAI, OpenRouter, OVHcloud, Perplexity, QuiverAI, Replicate, Sandflow, Stability AI, Vast.ai, Vercel AI Gateway, vLLM Semantic Router, xAI.

Subquadratic hosts SubQ Savant requests routed by Vercel AI Gateway.

Inference.net hosts MiniMax M3.1 Flash fallback requests routed by Vercel AI Gateway.

Recursive hosts Flint 1.1 requests routed by Vercel AI Gateway. Under its [model terms](https://recursive.com/legal/model-terms), Recursive keeps requests and outputs, uses them for model training, and may publish models trained on them as open weights. Do not send confidential data to this model.

Baseten hosts GLM-5.3, GLM-5.3-Flash, and Kimi K3 requests routed by Microsoft Azure, under Baseten's own data processing terms.

The [vLLM Semantic Router Decision API](https://decision.vllm-sr.ai/docs#logging) may log requests and outputs and use them for model training. Do not send confidential data to this provider.

**Community models.** Independent providers host external community models and their fallbacks. Check each provider’s data use and retention policies before sending sensitive information. See the [Privacy Policy](/privacy) for details.

Questions, including which host serves a specific model: **hello@pollinations.ai**
