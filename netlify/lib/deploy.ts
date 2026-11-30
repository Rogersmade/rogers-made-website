// Where this code is running, read from the request's Netlify context (never from settings).
import { isLiveDeploy } from "./email-templates.js";

// True only on the published production deploy (the live site at rogersmade.co.uk).
// Deploy previews, branch deploys, unpublished deploys and local development are false.
export const isLiveSite = () => isLiveDeploy((globalThis as any).Netlify?.context?.deploy);
