import { register } from "node:module";

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
});

register(new URL("./tsLoader.mjs", import.meta.url));
