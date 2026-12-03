# Studio token saver releases and qualification

Studio checks the stable releases of Ponytail, Caveman, Headroom and RTK daily at 4:30 a.m. Studio local time. The release manifest records each upstream tag and commit. The installer verifies the Headroom wheel, RTK binary and Caveman engine against their upstream digests and verifies Caveman’s signed checksums. It generates each Ponytail level with the official release’s instruction builder. Caveman’s writing instructions come from the released skills.

## Use release-tested settings

This switch applies one fixed configuration per tool to every new and existing chat on qualified model routes. The active release determines the table encoder, the RTK search setting, the Caveman writing level and the Ponytail coding level. The gateway runs the enabled steps in a fixed order. A newly qualified release applies to all eligible requests, including continuations. As a result, a cache prefix can require fresh processing after an upgrade that changes its representation. The per-request header `x-9router-token-saver: off` bypasses the four tools. Signed Claude/Fable conversations use the original protocol from their first turn.

Headroom and Caveman table encoding accept a tool-result array only after recovering its exact JSON values, types, row order and duplicates. Object key order and whitespace may change. Duplicate object keys and fractional numeric literals pass through as submitted. RTK’s native search filter must reconstruct every input byte. Both the UTF-8 size and the estimated token count must decrease. Timeout, truncation, invalid proof, expansion and unsupported content all preserve the original tool output. The manual setting called **Verified lossless mode** uses Studio’s Headroom adapter and verification bridge.

## Choosing settings for a release

Finance, pricing, legal interpretation, development, operational handoffs and search are test cases. Their results determine whether a single installation-wide configuration works across subjects and through a change of subject in one conversation. The release records the model, serving provider, requested speed and reasoning level, accuracy, input, output and cached tokens. The current Studio suite exercises GPT-6.2 Sol and Astra with Ultrafast requested at Low, XHigh and Max reasoning.

The release compares table encoders across all three structured-data tasks and permits at most one. RTK has a reversible search setting. Ponytail is assessed on working changes, project code reuse, fixing all affected callers, tests that catch a reference defect and added code. Caveman’s writing level is tested against ordinary and briefly instructed answers. A set of prompt levels must also pass with the same settings across the Studio tasks. The qualification records independent expert-source comparisons and holds a candidate on a demonstrated accuracy regression.

The public test adapter uses pinned Ponytail tasks and original hidden graders, Caveman fidelity cases and its scorer, Headroom sample generators, RTK command fixtures and TOON conformance examples. FinQA and CUAD contribute published answers for numerical questions and contract clauses. The single-tool comparisons in a quality file describe experimental conditions. The active configuration is stored in `fixedSettings`. [Public sources and runners](studio_saver_benchmarks.py) · [Independent dataset samples and attribution](studio_saver_independent_cases.json) · [Qualification](studio_saver_quality.py)

## Operations

The Token Saver page shows the four settings and installed versions. The daily service is `com.sickmeyer.9router-token-saver-updates`. Its source is `scripts/studio-saver-update.py`. It reuses immutable runtimes and saves the outcome in `~/.9router/token-savers/status.json`. An unchanged release and integration get a health check. Failed qualification retains the previous release. A post-activation health failure restores it.

The loopback service `com.sickmeyer.headroom` runs `scripts/studio_saver_service.py` on port 8787. The gateway sends each request’s enabled steps to the same immutable versioned worker endpoint for the duration of that request. Bundles, including `manifest.json`, `quality.json`, prompts, public benchmark sources and workers, live under `~/.9router/token-savers/releases/`. Previous bundles support rollback.

The updater includes the October 2,050-row ledger and native replay regressions. Gateway changes go through Studio’s build, isolated health checks and normal protected activation.
