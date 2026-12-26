# pi-discover-models

This pi extension discovers model IDs and token limits from `GET /models` on
the OpenAI-compatible endpoints you enable in `models.json`. Instead of listing
each model's token limits by hand and editing them when the endpoint changes,
the provider opts in and pi refreshes its catalog from the router.

## Install

```sh
pi install git:github.com/vchan/pi-discover-models
# or for one run:
pi -e git:github.com/vchan/pi-discover-models
```

Tested with pi 1.11.0. It uses `createProvider` with `fetchModels`,
`envApiKeyAuth`, `openAICompletionsApi`, `getBuiltinProviders` and
`getAgentDir`; older pi versions are untested.

## Configure a provider

An entry in `models.json` opts in with `"routerDiscovery": true`:

```json
{
  "providers": {
    "my-router": {
      "baseUrl": "https://llm.example.com/v1",
      "apiKey": "!security find-generic-password -a me -s llm-example-com-api-key -w",
      "compat": { "supportsDeveloperRole": false },
      "routerDiscovery": true,
      "modelOverrides": {
        "some-reasoning-model": {
          "reasoning": true,
          "thinkingLevelMap": { "off": "none" }
        }
      }
    }
  }
}
```

There is no `models` array or `api` line for an opted-in provider: the
extension supplies both. `apiKey` accepts the forms pi already supports,
including a literal key, `$ENV` interpolation and `!command` output; a stored
API-key login for the provider takes precedence over it. Restart pi after
adding or removing a provider here or after changing `routerDiscovery` on an
existing one; `/reload` can keep old registrations.

Provider ids from `getBuiltinProviders()`, the bundled `llama.cpp` provider and
any entry with `"oauth": "radius"` are never taken over, even when marked.

## What the router must return

`GET {baseUrl}/models` returns `{ "data": [ ... ] }`. Each row needs a nonblank
string `id` and both token limits, each a positive integer taken from the first
field in this order that holds one:

| Limit | Fields, first match wins |
|---|---|
| context window | `max_input_tokens`, `top_provider.context_length`, `context_length`, `context_window`, `max_model_len`, `max_context_length` |
| max output | `max_output_tokens`, `top_provider.max_completion_tokens`, `max_completion_tokens`, `max_tokens` |

Rows missing either limit are skipped, never defaulted, and a value that is not
a positive integer is ignored in favour of the next field. When no row is
usable the refresh fails, pi reports that it could not refresh the provider,
and the previous catalog stays.

`GET {baseUrl}/model/info` is optional. When a LiteLLM-style router answers it
with `{ "data": [ ... ] }` rows carrying `model_name` and `litellm_params`, a
name is dropped as an alias when it and the upstream model's own name each
have one deployment with equal `litellm_params`, and `/models` advertises
equal limits for both. The upstream name is the part of `litellm_params.model`
after its last `/`, such as `gpt-4o` in `openai/gpt-4o`. Without that endpoint
no name is dropped.

## Model defaults

Discovered models get `name` equal to the id, `input: ["text"]`,
`reasoning: false` and zero cost. Override each independently in
`modelOverrides`: `reasoning: true` with a `thinkingLevelMap` naming the
thinking values the router accepts, `input` where the model accepts more than
text, and `cost` where it is not free.

## Limits

- Only the `openai-completions` API is registered, and only API-key credentials
  are used for discovery. OAuth-only providers are not supported.
- Alias collapsing needs a LiteLLM-style `/model/info`; other routers keep
  every advertised name that has usable limits.
- A provider with an empty stored catalog cannot be named with `--model`: pi
  resolves that flag before any network refresh. Starting pi interactively or
  in RPC mode, and opening `/model`, request a refresh of the configured
  providers when online. `pi -p` on a missing saved default asks for one while
  pi picks an initial model, under a shared 5 s deadline. `pi --list-models`
  reads the stored catalog and `pi update --models` does not load extensions.
- Discovery follows the router list as served. A router that advertises a model
  whose backend is down shows it, and selecting it fails at request time.

## Development

Needs Node 22.19 or newer (direct TypeScript imports).

```sh
npm install
npm test
```

The tests write temporary agent directories, set `PI_CODING_AGENT_DIR`, stub
`fetch`, and drive the registered providers' `refreshModels` and `getModels`.
