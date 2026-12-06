import { createFileRoute } from "@tanstack/react-router";
import { FAQ } from "../components/news-faq/faq.tsx";

export const Route = createFileRoute("/_dashboard/help")({
    component: FAQ,
});
