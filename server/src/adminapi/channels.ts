import * as admin from "../admin/channels.ts";
import { object, string } from "../admin/schema.ts";
import { route } from "./route.ts";

const params = object("ChannelRef", { ref: string.doc("The channel's name or id.") });

export const channelRoutes = [
  route({
    method: "GET",
    path: "/channels",
    id: "listChannels",
    summary: "List the alert channels, with what each one's outbox holds, never their addresses",
    response: admin.ChannelList,
    run: admin.listChannels,
  }),
  route({
    method: "POST",
    path: "/channels",
    id: "addChannel",
    summary: "Add a Slack or signed-webhook alert channel; a webhook's signing secret is returned only this once",
    status: 201,
    body: admin.AddChannelRequest,
    response: admin.CreatedChannel,
    run: (service, caller, { body }) => admin.addChannel(service, caller, body),
  }),
  route({
    method: "POST",
    path: "/channels/{ref}/test",
    id: "testChannel",
    summary: "Send a test alert to a channel now and say whether it arrived",
    params,
    response: admin.ChannelTestResult,
    run: (service, caller, { params }) => admin.testChannel(service, caller, params),
  }),
  route({
    method: "DELETE",
    path: "/channels/{ref}",
    id: "removeChannel",
    summary: "Tell an alert channel it is being removed, remove it and give up the alerts still waiting for it",
    params,
    response: admin.Channel,
    run: (service, caller, { params }) => admin.removeChannel(service, caller, params),
  }),
];
