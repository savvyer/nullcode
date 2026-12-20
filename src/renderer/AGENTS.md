# Renderer

- Features are not switched off: code may rely on every service and registry being there. The shell only reads registries.
- User-facing text goes through `L`/`T`, in Russian and English.
- Model text is rendered as text nodes only; never use `dangerouslySetInnerHTML`.
- Menus, popovers and dialogs always come from `ui/kit/` (import `kit/index.ts`), and so does any button, picker, field or list row it has. What a second screen needs goes into the kit; a one-off control stays in its screen. Both use the sizes and colors at the top of `styles.css`.
- A tooltip is `data-tip` (the kit's `Tooltips` shows it), never `title`: the native one is small and slow.
- Check visuals with `pnpm mock`.
