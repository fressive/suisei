/// <reference types="vite/client" />

/**
 * CSS side-effect imports.
 *
 * Vite+ handles JSX natively and does not ship the `vite/client` types that
 * declare these. Declaring them here keeps the side-effect import in
 * `main.tsx` type-checked.
 */
declare module "*.css";
