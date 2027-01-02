# Service Providers

**Last updated: 2027-01-02**

These providers process personal data for us. Some process it outside the EEA, including in the United States; see the [Privacy Policy](/privacy) for transfer safeguards.

## Infrastructure and tools

| Provider | Purpose |
| --- | --- |
| Cloudflare | Dashboard and API hosting, account data storage, media storage and caching, tool and speech generation containers, and account email delivery |
| Microsoft Azure | Managed PostgreSQL in Sweden for Open WebUI accounts, chats, and document search data |
| Tinybird | Usage and billing analytics, recent generated-file records for the personal Media library |
| Stripe | Payments, invoices, and payment fraud prevention through Stripe Radar |
| Google Workspace | Support email |
| E2B | Isolated sandboxes for running code |
| Exa | Web search |
| Composio | Connected-account tools |

## Model providers

Your request may reach the provider of your selected model and any fallback providers. When you request safety checks or a model requires them, Amazon Bedrock may process your prompt for those checks. OpenRouter, Vercel AI Gateway, and InferencePort pass requests on to the model's host.

Alibaba Cloud, Amazon Bedrock, Anthropic, AssemblyAI, Cloudflare, DeepInfra, ElevenLabs, fal.ai, Fireworks AI, Google, InferencePort, Microsoft Azure, Mistral AI, Novita AI, OpenAI, OpenRouter, OVHcloud, Perplexity, QuiverAI, Replicate, Sandflow, Stability AI, Vast.ai, Vercel AI Gateway, xAI.

Meshy hosts Meshy 7.5 requests routed by fal.ai.

Meta hosts Muse Wonder 1.0 requests routed by Vercel AI Gateway, with fallback requests routed by OpenRouter. Vercel AI Gateway may also route Muse Ember and Muse Spark 1.2 and 1.3 requests to Meta, along with fallback requests for Muse Image 2 and Muse Video 2.

Together AI hosts fallback requests for Muse Glimmer 30B and Nemotron 3.5 Super VL routed by OpenRouter.

Nace.AI hosts Drex Max v2 requests routed by Vercel AI Gateway. DeepInfra hosts the OpenRouter fallback.

Chutes hosts Gemma 4 26B requests routed by OpenRouter. Prime Intellect hosts Gemma 4 31B fallback requests routed by OpenRouter. Google Vertex AI hosts Gemini Decision 2 fallback requests routed by OpenRouter.

Subquadratic hosts SubQ Savant requests routed by Vercel AI Gateway.

Thinking Machines hosts Inkling Small requests routed by Vercel AI Gateway.

Sourceful hosts Riverflow 2.7 Pro requests routed by OpenRouter.

Particle AI hosts Particle-1 requests routed by Vercel AI Gateway and OpenRouter.

Inference.net hosts MiniMax M3.1 Flash fallback requests routed by Vercel AI Gateway.

Moonshot AI hosts Kimi K3.2 Flash requests routed by Vercel AI Gateway and OpenRouter. Vercel AI Gateway may also route Kimi K3.1 Pro and Kimi K3.1 Pro Highspeed fallback requests to Moonshot AI.

Baseten hosts GLM-5.3, GLM-5.3-Flash, and Kimi K3 requests routed by Microsoft Azure, under Baseten's own data processing terms. Baseten also hosts Muse Spark Open fallback requests routed by Vercel AI Gateway.

**Community models.** Independent providers host external community models and their fallbacks. Check each provider’s data use and retention policies before sending sensitive information. See the [Privacy Policy](/privacy) for details.

Questions, including which host serves a specific model: **hello@pollinations.ai**
