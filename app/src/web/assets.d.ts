/** Image files imported by the UI resolve to the URL Bun serves them at. */
declare module '*.svg' {
  const url: string;
  export default url;
}
