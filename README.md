# NovaDB — External Design Documentation

NovaDB is a multi-model data service with a single commit chain: one replicated log is
the only source of truth, and every query surface — relational SQL, property-graph Cypher,
SPARQL with a third ontology projection, vector search, and AI-assisted ontology learning —
reads a consistent projection of that same log. There is no second write path and no second
truth.

This repository is the **public, English-only external design documentation** for NovaDB.
It contains the high-level architecture, the user manual, the AI extension guide, and the
evaluation and acceptance protocol. Internal working documents — competitive landscape,
optimization roadmap, audit reports and progress tracking — live in a separate repository
and are deliberately kept out of this one.

## Status

| Item | State |
|---|---|
| Architecture contract | Frozen and documented (see [docs/architecture/overview.md](docs/architecture/overview.md)) |
| Public release | **Not yet published** — no npm packages, Docker images, or Helm charts are released, and none are supported |
| SOTA claims | **None.** No public benchmark claim is made until the protocol in [docs/benchmarks/evaluation-protocol.md](docs/benchmarks/evaluation-protocol.md) has been executed in CI with published evidence |
| Documentation language | English only |

> Honesty rule: this repository states only what is implemented and measured. Anything not
> yet measured is labeled as pending rather than implied.

## Documentation map

| Document | Question it answers |
|---|---|
| [docs/architecture/overview.md](docs/architecture/overview.md) | What are the invariants, layers, and deployment topology? How does the AI extension fit on top of the kernel? |
| [docs/guides/user-manual.md](docs/guides/user-manual.md) | How do I model data, write, query, manage tenants, and read errors? |
| [docs/guides/ai-extension.md](docs/guides/ai-extension.md) | How do I configure and call the unified AI extension (LLM, embeddings, ontology learning, agents and skills)? |
| [docs/benchmarks/evaluation-protocol.md](docs/benchmarks/evaluation-protocol.md) | What is measured, against which datasets and competitors, with which statistics and acceptance gates? |

## Core invariants at a glance

1. **One log, many readings, one write authority.** Online writes enter the embedded
   key-value environment and the Multi-Raft consensus log; every analytical surface is a
   read-only projection of the committed log.
2. **One commit chain.** Every request — canonical resource API or semantic endpoint —
   converges on a single leader `append`. Extension handles and sidecars hold no
   cross-node state.
3. **Thin envelope.** Successful control-plane responses use exactly five keys:
   `results / applied / degraded / checks / explain`. Errors use `application/problem+json`.
   External protocols (SQL wire, S3-style, Kafka wire, OTLP) are mapped at the protocol
   boundary; the envelope never crosses it.
4. **Tenancy is one unit.** A tenant is the same ownership unit for authorization, quota,
   audit, and key space. Access contexts are leases bound to `(principal, tenant, epoch)`.
5. **Explicit refusal.** Every rejection carries a named machine-readable code. There are no
   silent degradations and no empty-set fallbacks for unmet watermarks.
6. **Provider-agnostic AI.** LLM and embedding providers are injected through a
   provider-neutral abstraction; DeepSeek and Zhipu GLM are configured reference providers,
   not hard-coded dependencies.

## License and contributions

This repository contains documentation only. All changes are authored under the
organizational identity `Lambertyan` and must pass the documentation gate in
[.github/workflows/ci.yml](.github/workflows/ci.yml) before merge.
