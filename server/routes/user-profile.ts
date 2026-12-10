// Per-account About me. The owner comes from the signed-in session, never
// from the request body, a path parameter, or the bot/thread that happens to
// be in context.
import { listLearnedFacts, removeLearned } from "../profile-learned.ts";
import {
  readAboutMe,
  writeAboutMe,
  type ProfileOwner,
} from "../user-profile.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface UserProfileRouteDeps {
  /** The signed-in account, or null when this request cannot name one. */
  owner(auth: Parameters<RouteHandler>[0]["auth"]): ProfileOwner;
}

const TEXT_MAX = 24_000;

export function createUserProfileRoutes(deps: UserProfileRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const isProfile = path === "/api/users/me/profile";
    const isLearned = path === "/api/users/me/profile/learned";
    const remove = path.match(/^\/api\/users\/me\/profile\/learned\/([\w-]+)\/remove$/);
    if (!isProfile && !isLearned && !remove) return PASS;

    const owner = deps.owner(auth);
    if (!owner) return json(res, 401, { error: "sign in to manage your profile" });

    if (method === "GET" && isProfile) {
      return json(res, 200, { aboutMe: readAboutMe(owner) });
    }

    if (method === "PUT" && isProfile) {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "body must be a JSON object" });
      }
      const keys = Object.keys(body);
      if (keys.some((key) => key !== "aboutMe")) {
        return json(res, 400, { error: "only aboutMe can be saved here" });
      }
      if (typeof body.aboutMe !== "string") {
        return json(res, 400, { error: "aboutMe must be text" });
      }
      if (body.aboutMe.length > TEXT_MAX) {
        return json(res, 400, { error: `About me is limited to ${TEXT_MAX} characters` });
      }
      writeAboutMe(owner, body.aboutMe);
      return json(res, 200, { aboutMe: body.aboutMe });
    }

    if (method === "GET" && isLearned) {
      return json(res, 200, { learned: listLearnedFacts(owner) });
    }

    if (method === "POST" && remove) {
      const removed = removeLearned(owner, remove[1]!, readAboutMe(owner), (aboutMe) => writeAboutMe(owner, aboutMe));
      if (!removed) return json(res, 404, { error: "That fact was already removed." });
      return json(res, 200, { ok: true, aboutMe: removed.aboutMe, learned: listLearnedFacts(owner) });
    }

    return json(res, 405, { error: "method not allowed" });
  };
}
