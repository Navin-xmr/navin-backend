# Dependency decisions

## toml (via @stellar/stellar-sdk) — #1172

- `@stellar/stellar-sdk` 14.x/15.x pins `toml@^3.0.0` (advisories affect `toml <= 5.0.0`, patched in 5.0.1).
- Every SDK release that drops `toml` (16.x, 17.x → `smol-toml`) requires **Node >= 22**; CI (`.github/workflows/ci.yml`) and the `Dockerfile` pin Node 20, so an SDK upgrade is not a drop-in change. It also crosses major versions of `@stellar/stellar-base`.
- Resolution: scoped npm override `"@stellar/stellar-sdk": { "toml": "^5.0.1" }` in `package.json`. The SDK only calls `toml.parse()` (in `StellarToml.Resolver`), which is unchanged in 5.x; this app does not use `StellarToml`, so the vulnerable code path is not reachable from our code either way.
- Follow-up: move CI/Docker to Node 22 and upgrade the SDK to 16.x/17.x, then delete the override.

## Deprecation notices (no change made)

- `@stellar/stellar-base@14`: deprecated ("rolled into @stellar/stellar-sdk"); it is a transitive dependency of the SDK and is resolved by the same SDK upgrade. Not imported directly by this repo.
- `prom-client@15`: npm marks it "replaced by @prometheus-io/client". It still works and is the only runtime use for metrics; migration is a separate change and was not made here.
- `yamljs@0.3.0`: unmaintained (last publish Oct 2025), pulls `glob@7` (moderate advisory, audit suggests no non-breaking fix). Used only to load `docs/swagger.yaml`; a replacement (e.g. `yaml`/`js-yaml`) is recommended as a separate change.
