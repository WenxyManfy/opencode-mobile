import java.awt.image.BufferedImage;
import java.io.File;
import java.io.IOException;
import javax.imageio.ImageIO;

// The disposable AOSP input method has three 68 dp buttons. Check the actual
// background and button colors, so a light theme or a white dialog can pass.
class CheckScreenshots {
    private static boolean band(BufferedImage image, int y, int color) {
        int matches = 0;
        for (int i = 1; i < 16; i++) {
            if (image.getRGB(image.getWidth() * i / 16, y) == color) matches++;
        }
        return matches >= 12;
    }

    private static boolean hasTestKeyboard(BufferedImage image) {
        int bottom = image.getHeight() - 1;
        // Allow for an inset or an input method still sliding into place.
        // Two adjacent buttons suffice when one of the three is pressed.
        for (int y = bottom; y >= Math.max(0, bottom - 480); y -= 2) {
            if (!band(image, y, 0xffd9dadc)) continue;
            for (int step : new int[] {102, 136}) { // 240 and 320 dpi
                if (y < 2 * step) continue;
                if (band(image, y - step / 4, 0xffd6d7d7)
                        && band(image, y - step, 0xffd9dadc)
                        && band(image, y - step - step / 4, 0xffd6d7d7)
                        && band(image, y - 2 * step, 0xffd9dadc)) return true;
            }
        }
        return false;
    }

    public static void main(String[] files) throws IOException {
        for (String path : files) {
            BufferedImage image = ImageIO.read(new File(path));
            if (image == null) throw new IOException("Unreadable screenshot: " + path);
            if (hasTestKeyboard(image)) {
                throw new IOException("Hide the test keyboard and recapture: " + path);
            }
        }
    }
}
