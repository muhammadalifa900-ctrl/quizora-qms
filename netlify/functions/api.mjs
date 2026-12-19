import { createApp } from "./lib/app.js";

const app = createApp();

export default async function handler(req, context) {
  return app(req, context);
}

export const config = {
  path: "/api/*",
};
