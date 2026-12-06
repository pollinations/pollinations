import { createFileRoute, redirect } from "@tanstack/react-router";
import { findFaqQuestion } from "../components/news-faq/faq-topics.ts";
import { News } from "../components/news-faq/news.tsx";

export const Route = createFileRoute("/_dashboard/news")({
    beforeLoad: ({ location: { hash } }) => {
        if (hash === "faq" || findFaqQuestion(hash)) {
            throw redirect({ to: "/help", hash, replace: true });
        }
    },
    component: News,
});
