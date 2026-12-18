import { createFileRoute } from "@tanstack/react-router";
import { Help } from "../components/help/help.tsx";

export const Route = createFileRoute("/_dashboard/help")({
    component: Help,
});
