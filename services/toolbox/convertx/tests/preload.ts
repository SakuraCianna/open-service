import { mkdirSync } from "node:fs";
process.env.NODE_ENV = "production";
process.env.WORKSPACE_ROOT = "/workspace";
process.env.WEBROOT = "/toolbox/convert";
mkdirSync("/workspace", {recursive:true});
