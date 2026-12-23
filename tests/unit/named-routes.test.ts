import { expect, it } from "vitest";
import { namedRoutes } from "~/infrastructure/realtime/namedRoutes";
import contract from "../fixtures/named-routes/contract.json";

it.each(contract.cases)("names the routes of $title / $body", ({ title, body, routes }) => {
  expect(namedRoutes(title, body, contract.routeNames)).toEqual(routes);
});
