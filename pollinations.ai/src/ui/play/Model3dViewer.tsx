import { useEffect } from "react";

declare module "react" {
    namespace JSX {
        interface IntrinsicElements {
            "model-viewer": HTMLAttributes<HTMLElement> & {
                src: string;
                alt: string;
                "camera-controls"?: boolean;
                "auto-rotate"?: boolean;
                "touch-action"?: string;
                "shadow-intensity"?: string;
            };
        }
    }
}

/** A GLB the visitor can orbit. The viewer and three.js load on first use. */
export function Model3dViewer({ url }: { url: string }) {
    useEffect(() => {
        void import("@google/model-viewer");
    }, []);
    return (
        <model-viewer
            src={url}
            alt="Generated 3D model"
            camera-controls
            auto-rotate
            touch-action="pan-y"
            shadow-intensity="1"
            className="block h-[min(70dvh,480px)] w-full"
        />
    );
}
