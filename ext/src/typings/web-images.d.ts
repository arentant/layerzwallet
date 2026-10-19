/** PNGs imported by shared web presentation are resolved to URLs by Vite/webpack. */
declare module '*.png' {
  const src: string;
  export default src;
}
