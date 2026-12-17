# Renderer

- Features are not switched off: code may rely on every service and registry being there. The shell only reads registries.
- User-facing text goes through `L`/`T`, in Russian and English.
- Model text is rendered as text nodes only; never use `dangerouslySetInnerHTML`.
- Controls come from `ui/kit/` (import `kit/index.ts`): a screen neither writes its own button, menu, popover or dialog nor restyles one. A missing control or variant is added there, with the sizes and colors at the top of `styles.css`.
- Check visuals with `pnpm mock`.
