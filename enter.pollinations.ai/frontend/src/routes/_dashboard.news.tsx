import { createFileRoute, redirect } from "@tanstack/react-router";
import { findFaqTopic } from "../components/news-faq/faq-topics.ts";
import { News } from "../components/news-faq/news.tsx";

export const Route = createFileRoute("/_dashboard/news")({
    beforeLoad: ({ location: { hash } }) => {
        if (hash === "faq" || findFaqTopic(hash)) {
            throw redirect({ to: "/faq", hash, replace: true });
        }
    },
    component: News,
});
