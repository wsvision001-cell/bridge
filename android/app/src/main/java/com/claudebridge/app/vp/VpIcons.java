package com.claudebridge.app.vp;

// 生成文件，别手改：node scripts/gen-native-icons.mjs（来源 web/src/lib/viewerIcons.js）。
final class VpIcons {
    private VpIcons() {}

    /** 24 网格里的 SVG 片段；没有这枚图标返回 null。 */
    static String svg(String name) {
        switch (name) {
            case "back": return "<path d=\"M14.5 5.5 8 12l6.5 6.5\"/>";
            case "more": return "<circle cx=\"6\" cy=\"12\" r=\"1.45\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"12\" cy=\"12\" r=\"1.45\" fill=\"currentColor\" stroke=\"none\"/><circle cx=\"18\" cy=\"12\" r=\"1.45\" fill=\"currentColor\" stroke=\"none\"/>";
            case "close": return "<path d=\"M6.5 6.5l11 11M17.5 6.5l-11 11\"/>";
            case "prev": return "<path d=\"M15 5.5 8.5 12l6.5 6.5\"/>";
            case "chev": return "<path d=\"m9.5 6.5 5.5 5.5-5.5 5.5\"/>";
            case "check": return "<path d=\"m5.5 12.5 4.25 4.25L18.5 8\"/>";
            case "info": return "<circle cx=\"12\" cy=\"12\" r=\"8.25\"/><path d=\"M12 11v5\"/><path d=\"M12 7.9h.01\" stroke-width=\"2.3\"/>";
            case "download": return "<path d=\"M12 4.5v10M7.75 10.5 12 14.75l4.25-4.25\"/><path d=\"M5 19.5h14\"/>";
            case "share": return "<path d=\"M12 3.75v11M8 7.5l4-3.75 4 3.75\"/><path d=\"M8.5 10.5H7a2.5 2.5 0 0 0-2.5 2.5v5A2.5 2.5 0 0 0 7 20.5h10a2.5 2.5 0 0 0 2.5-2.5v-5a2.5 2.5 0 0 0-2.5-2.5h-1.5\"/>";
            case "openWith": return "<rect x=\"4\" y=\"4\" width=\"6.75\" height=\"6.75\" rx=\"1.8\"/><rect x=\"4\" y=\"13.25\" width=\"6.75\" height=\"6.75\" rx=\"1.8\"/><rect x=\"13.25\" y=\"13.25\" width=\"6.75\" height=\"6.75\" rx=\"1.8\"/><path d=\"M14.25 4.5h5.25v5.25M19.25 4.75l-4.75 4.75\"/>";
            case "folder": return "<path d=\"M3.5 7.6A2.6 2.6 0 0 1 6.1 5h3.1c.5 0 1 .2 1.3.6l1.3 1.5h6.1a2.6 2.6 0 0 1 2.6 2.6v7.7a2.6 2.6 0 0 1-2.6 2.6H6.1a2.6 2.6 0 0 1-2.6-2.6z\"/><path d=\"M3.5 10.5h17\"/>";
            case "lock": return "<rect x=\"5\" y=\"10.5\" width=\"14\" height=\"9.75\" rx=\"2.4\"/><path d=\"M8.25 10.5V8a3.75 3.75 0 0 1 7.5 0v2.5\"/>";
            case "unlock": return "<rect x=\"5\" y=\"10.5\" width=\"14\" height=\"9.75\" rx=\"2.4\"/><path d=\"M8.25 10.5V8a3.75 3.75 0 0 1 7.3-1.2\"/>";
            case "retry": return "<path d=\"M4.75 12a7.25 7.25 0 1 0 2.12-5.13\"/><path d=\"M4.5 4.75v3.75h3.75\"/>";
            case "play": return "<path d=\"M8 5.6v12.8a1 1 0 0 0 1.52.85l10.2-6.4a1 1 0 0 0 0-1.7L9.52 4.75A1 1 0 0 0 8 5.6Z\"/>";
            case "pause": return "<rect x=\"6.5\" y=\"5\" width=\"3.8\" height=\"14\" rx=\"1.3\"/><rect x=\"13.7\" y=\"5\" width=\"3.8\" height=\"14\" rx=\"1.3\"/>";
            case "replay": return "<g class=\"vi-spin\"><path d=\"M12 5a7.9 7.9 0 1 1-5.87 2.61\"/><path fill=\"currentColor\" stroke-width=\"1\" d=\"M12.3 2.85v4.3L9 5z\"/></g>";
            case "fastForward": return "<path d=\"M4.5 6.6v10.8a.6.6 0 0 0 .95.5l6.3-5.4a.6.6 0 0 0 0-1l-6.3-5.4a.6.6 0 0 0-.95.5Z\"/><path d=\"M12.5 6.6v10.8a.6.6 0 0 0 .95.5l6.3-5.4a.6.6 0 0 0 0-1l-6.3-5.4a.6.6 0 0 0-.95.5Z\"/>";
            case "skipBack": return "<g class=\"vi-spin\"><path d=\"M12 5a7.9 7.9 0 1 1-5.87 2.61\"/><path fill=\"currentColor\" stroke-width=\"1\" d=\"M12.3 2.85v4.3L9 5z\"/></g>";
            case "skipFwd": return "<g class=\"vi-spin\"><path d=\"M12 5a7.9 7.9 0 1 0 5.87 2.61\"/><path fill=\"currentColor\" stroke-width=\"1\" d=\"M11.7 2.85v4.3L15 5z\"/></g>";
            case "skipBack10": return "<g class=\"vi-spin\"><path d=\"M12 5a7.9 7.9 0 1 1-5.87 2.61\"/><path fill=\"currentColor\" stroke-width=\"1\" d=\"M12.3 2.85v4.3L9 5z\"/></g><path stroke-width=\"1.5\" d=\"M8.45 11.1 9.9 9.8v6.2\"/><rect stroke-width=\"1.5\" x=\"12\" y=\"9.8\" width=\"3.7\" height=\"6.2\" rx=\"1.85\" ry=\"2.5\"/>";
            case "skipFwd10": return "<g class=\"vi-spin\"><path d=\"M12 5a7.9 7.9 0 1 0 5.87 2.61\"/><path fill=\"currentColor\" stroke-width=\"1\" d=\"M11.7 2.85v4.3L15 5z\"/></g><path stroke-width=\"1.5\" d=\"M8.45 11.1 9.9 9.8v6.2\"/><rect stroke-width=\"1.5\" x=\"12\" y=\"9.8\" width=\"3.7\" height=\"6.2\" rx=\"1.85\" ry=\"2.5\"/>";
            case "nextTrack": return "<path stroke-width=\"2.2\" d=\"M17.6 6.2v11.6\"/><path fill=\"currentColor\" stroke-width=\"1.2\" d=\"M6.2 6.6v10.8l7.9-5.4z\"/>";
            case "settings": return "<path fill=\"currentColor\" stroke-width=\"1.2\" fill-rule=\"evenodd\" d=\"M10.31 5.21 10.69 2.79h2.62l.38 2.42 1.92.79 1.97-1.44 1.86 1.86L18 8.39l.79 1.92 2.42.38v2.62l-2.42.38-.79 1.92 1.44 1.97-1.86 1.86L15.61 18l-1.92.79-.38 2.42h-2.62l-.38-2.42L8.39 18l-1.97 1.44-1.86-1.86L6 15.61l-.79-1.92-2.42-.38v-2.62l2.42-.38L6 8.39 4.56 6.42l1.86-1.86L8.39 6zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z\"/>";
            case "speed": return "<path d=\"M4.6 16.5a8 8 0 1 1 14.8 0\"/><path d=\"m12 13.5 3.8-3.8\"/><circle cx=\"12\" cy=\"13.5\" r=\"1.3\" fill=\"currentColor\" stroke=\"none\"/>";
            case "quality": return "<path d=\"M4 8h8.5M17.5 8H20M4 16h2.5M11.5 16H20\"/><circle cx=\"15\" cy=\"8\" r=\"2.5\"/><circle cx=\"9\" cy=\"16\" r=\"2.5\"/>";
            case "loop": return "<path d=\"M17 3.75 19.75 6.5 17 9.25\"/><path d=\"M4.25 11.5V10a3.5 3.5 0 0 1 3.5-3.5h12\"/><path d=\"M7 20.25 4.25 17.5 7 14.75\"/><path d=\"M19.75 12.5V14a3.5 3.5 0 0 1-3.5 3.5h-12\"/>";
            case "subtitles": return "<rect x=\"3.5\" y=\"5.25\" width=\"17\" height=\"13.5\" rx=\"2.8\"/><path d=\"M7.25 12.25h3M12.75 12.25h4M7.25 15.25h5.5M15.25 15.25h1.5\"/>";
            case "pip": return "<rect x=\"3.5\" y=\"5.25\" width=\"17\" height=\"13.5\" rx=\"2.8\"/><rect fill=\"currentColor\" stroke-width=\"1\" x=\"11.6\" y=\"11.4\" width=\"6.2\" height=\"4.6\" rx=\"1\"/>";
            case "fullscreen": return "<path d=\"M4.5 9.25v-2.5A2.25 2.25 0 0 1 6.75 4.5h2.5M14.75 4.5h2.5a2.25 2.25 0 0 1 2.25 2.25v2.5M19.5 14.75v2.5a2.25 2.25 0 0 1-2.25 2.25h-2.5M9.25 19.5h-2.5a2.25 2.25 0 0 1-2.25-2.25v-2.5\"/>";
            case "exitFullscreen": return "<path d=\"M9.25 4.5V7a2.25 2.25 0 0 1-2.25 2.25H4.5M19.5 9.25H17A2.25 2.25 0 0 1 14.75 7V4.5M14.75 19.5V17A2.25 2.25 0 0 1 17 14.75h2.5M4.5 14.75H7A2.25 2.25 0 0 1 9.25 17v2.5\"/>";
            case "brightness": return "<circle cx=\"12\" cy=\"12\" r=\"3.6\"/><path d=\"M12 3.5v1.8M12 18.7v1.8M3.5 12h1.8M18.7 12h1.8M5.99 5.99l1.27 1.27M16.74 16.74l1.27 1.27M5.99 18.01l1.27-1.27M16.74 7.26l1.27-1.27\"/>";
            case "volumeHigh": return "<path fill=\"currentColor\" stroke-width=\"1.2\" d=\"M11.2 6 7.3 9.4H5.1v5.2h2.2l3.9 3.4z\"/><path d=\"M15 9.2a4 4 0 0 1 0 5.6M17.6 6.6a7.6 7.6 0 0 1 0 10.8\"/>";
            case "volumeLow": return "<path fill=\"currentColor\" stroke-width=\"1.2\" d=\"M11.2 6 7.3 9.4H5.1v5.2h2.2l3.9 3.4z\"/><path d=\"M15 9.2a4 4 0 0 1 0 5.6\"/>";
            case "mute": return "<path fill=\"currentColor\" stroke-width=\"1.2\" d=\"M11.2 6 7.3 9.4H5.1v5.2h2.2l3.9 3.4z\"/><path d=\"m15.5 9.5 5 5M20.5 9.5l-5 5\"/>";
            case "error": return "<circle cx=\"12\" cy=\"12\" r=\"8.25\"/><path d=\"M12 7.75v5\"/><path d=\"M12 16.1h.01\" stroke-width=\"2.3\"/>";
            default: return null;
        }
    }

    /** 整枚按实心画（fill、不描边）的那几枚。 */
    static boolean solid(String name) {
        switch (name) {
            case "play":
            case "pause":
            case "fastForward":
                return true;
            default: return false;
        }
    }
}
