import "@pollinations/ui/app.css";
import { signIn } from "@pollinations/auth/react";
import { DashboardSignIn } from "@pollinations/ui/auth";
import { createRoot } from "react-dom/client";

const root = document.getElementById("root");
if (!root) throw new Error("Missing sign-in root");
createRoot(root).render(
    <DashboardSignIn
        appName="the staging site"
        audience="team"
        sessionError={
            root.hasAttribute("data-unavailable")
                ? "Staging is temporarily unavailable. Reload to try again."
                : null
        }
        onSignIn={signIn}
    />,
);
