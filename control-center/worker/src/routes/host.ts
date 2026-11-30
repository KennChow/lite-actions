import {body, type Router} from "../router";
import {ingestHostHeartbeat} from "../services/ingest";

export function hostRoutes(router: Router) {
  router.add("POST", "/api/v1/host/heartbeat", async context =>
    Response.json(await ingestHostHeartbeat(context, await body(context))));
}
