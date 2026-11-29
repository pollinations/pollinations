import { Section } from "@pollinations/ui";
import { createFileRoute } from "@tanstack/react-router";
import { FAQ } from "../components/news-faq/faq.tsx";

export const Route = createFileRoute("/_dashboard/faq")({
    component: FaqPage,
});

function FaqPage() {
    return (
        <Section
            title="FAQ"
            id="faq"
            framed={false}
            className="polli:scroll-mt-16 polli:lg:scroll-mt-10"
            titleClassName="px-4 sm:px-1"
        >
            <FAQ />
        </Section>
    );
}
