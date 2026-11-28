# Renderer

- Every feature is a switchable module (`FeatureDef`); the shell only reads registries.
- User-facing text goes through `L`/`T`, in Russian and English.
- Model text is rendered as text nodes only; never use `dangerouslySetInnerHTML`.
- Check visuals with `pnpm mock`.
