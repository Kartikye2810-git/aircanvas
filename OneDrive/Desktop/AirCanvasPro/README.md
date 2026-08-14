# AirCanvas Pro

AirCanvas Pro is a modern, responsive web application that lets you paint in the air using hand gestures via your webcam. Built entirely with client-side technologies using MediaPipe Hands, HTML5 Canvas, and Vanilla JavaScript.

## 🎨 Features
- **Gesture Control**: Draw, Erase, Clear, and Undo entirely using hand gestures.
- **Client-Side Processing**: No data is sent to any server. Everything runs securely and instantly in your browser.
- **Responsive UI**: Sleek dark mode design with a glassmorphism aesthetic.
- **Export**: Save your artwork directly to your device as a PNG.

## 🚀 Setup Instructions
1. Open the `AirCanvasPro` directory.
2. Double-click the `index.html` file to open it in any modern web browser (Chrome 90+, Firefox 90+ recommended).
3. Allow camera access when prompted by the browser.
4. Keep your hand in front of the camera and follow the on-screen gesture guide.

*(Note: For optimal performance, ensure you have decent lighting so the webcam can accurately detect your hand.)*

## ✌️ Gestures
- **Draw**: Pinch Index and Thumb (keep other fingers open).
- **Erase**: Extend Pinky Finger only.
- **Undo**: Peace Sign (Index + Middle extended).
- **Clear Canvas**: Open Palm (All 5 fingers extended wide).
- **Pause/Hover**: Closed Fist or any unrecognized gesture.

## 🛠️ Technical Stack
- **Frontend**: HTML5 Canvas, Vanilla JavaScript
- **Styling**: Tailwind CSS (via CDN) + Custom CSS
- **Machine Learning**: Google's MediaPipe Hands (`@mediapipe/hands`)

## 💡 Performance
The application targets a consistent 30-60 FPS. Performance depends heavily on the client machine's processing capabilities, as the hand tracking model runs directly in the browser's JavaScript environment.
