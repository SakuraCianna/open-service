import { Elysia } from "elysia";
export { userService } from "../services/user";

// Portal users belong to Core; this worker has no password or session endpoints.
export const user = new Elysia();
