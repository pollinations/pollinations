import { createFileRoute, redirect } from "@tanstack/react-router";
import { findHelpQuestion } from "../components/help/help-topics.ts";
import { News } from "../components/news/news.tsx";

export const Route = createFileRoute("/_dashboard/news")({
    beforeLoad: ({ location: { hash } }) => {
        if (hash === "faq" || findHelpQuestion(hash)) {
            throw redirect({ to: "/help", hash, replace: true });
        }
    },
    component: News,
});
