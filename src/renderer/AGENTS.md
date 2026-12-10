# Renderer

- Features are not switched off: code may rely on every service and registry being there. The shell only reads registries.
- User-facing text goes through `L`/`T`, in Russian and English.
- Model text is rendered as text nodes only; never use `dangerouslySetInnerHTML`.
- Check visuals with `pnpm mock`.
