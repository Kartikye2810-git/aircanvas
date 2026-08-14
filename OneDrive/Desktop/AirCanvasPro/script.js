// --- Globals & State ---
const videoElement = document.getElementById('input_video');
const videoCanvas = document.getElementById('video_canvas');
const videoCtx = videoCanvas.getContext('2d');
const outputCanvas = document.getElementById('output_canvas');
const outputCtx = outputCanvas.getContext('2d');

const statusText = document.getElementById('status-text');
const statusDot = document.getElementById('status-dot');
const fpsCounter = document.getElementById('fps-counter');

// State
let currentColor = '#ffffff';
let currentSize = 10;
let strokes = []; // Array of strokes for Undo/Redo
let undoStack = []; // Array of image data or stroke paths

// Multi-hand state
let trackingMode = 2; // 1 or 2

function createHandState() {
    return {
        isDrawing: false,
        lastX: 0, lastY: 0,
        smoothedX: window.innerWidth / 2,
        smoothedY: window.innerHeight / 2,
        currentGesture: 'IDLE',
        confirmedGesture: 'IDLE',
        gestureBuffer: 'IDLE',
        gestureBufferCount: 0,
        activeStroke: null,
        swipeStartX: 0,
        swipeStartY: 0,
        swipeStartTime: 0,
        swipeTriggered: false,
        hoveredStroke: null,
        framesAbsent: 0,
        lastWristX: 0,
        lastWristY: 0,
        lastVelocity: 0,
        // Position history ring buffer for jitter suppression
        posHistory: [],
        posHistoryMax: 5,
        // Separate drag-smoothed coordinates
        dragSmoothedX: 0,
        dragSmoothedY: 0,
        dragState: {
            isDragging: false,
            dragConfirmed: false, // Requires dead-zone threshold before actual move
            selectedStroke: null,
            startX: 0,
            startY: 0,
            originalPoints: null,
            isOverTrash: false
        }
    };
}

const handStates = {
    'Left': createHandState(),
    'Right': createHandState()
};

// Configuration
const CONFIDENCE = 0.8;
const SMOOTHING_MIN = 0.10;  // Heavy smoothing for still/slow hands (more stable)
const SMOOTHING_MAX = 0.50;  // Light smoothing for fast movement
const DRAG_SMOOTHING = 0.18; // Extra-heavy smoothing specifically for drag moves
const DRAG_DEAD_ZONE = 12;   // Pixels of movement required before drag actually starts moving
const GESTURE_DEBOUNCE_FRAMES = 4; // Increased from 3 for more stable gesture locks
const HAND_LOSS_GRACE_FRAMES = 12;
const HAND_SWAP_DISTANCE_THRESHOLD = 0.15;

// Undo/Redo swipe configuration
const SWIPE_MIN_DISTANCE = 200;   // Pixels (increased from 150)
const SWIPE_MAX_TIME = 350;       // ms window for swipe
const SWIPE_MAX_Y_DRIFT = 100;    // Max vertical drift to qualify as horizontal swipe
const SWIPE_COOLDOWN_FRAMES = 30; // Frames to wait between successive swipes
let swipeCooldown = 0;

// FPS calculation
let lastFrameTime = performance.now();
let frameCount = 0;

// Global Cooldowns
let undoCooldown = 0;
let clearCooldown = 0;

// Drawing State
let allStrokes = []; // [{ points: [{x,y}], color, size, isEraser, bounds }]
let redoStack = []; 
// hoveredStroke is now per-hand in handStates

/**
 * Calculates shortest distance from (px, py) to any point on a stroke.
 */
function getDistanceToStroke(px, py, stroke) {
    let minDist = Infinity;
    // Performance: Only check every few points if stroke is very long
    const step = stroke.points.length > 100 ? 10 : 2;
    for (let i = 0; i < stroke.points.length; i += step) {
        const p = stroke.points[i];
        const d = Math.sqrt((px - p.x)**2 + (py - p.y)**2);
        if (d < minDist) minDist = d;
        if (minDist < 5) break; // Optimization: close enough
    }
    return minDist;
}

/**
 * Redraws all strokes in the allStrokes array onto the output canvas.
 */
function renderAllStrokes() {
    outputCtx.clearRect(0, 0, outputCanvas.width, outputCanvas.height);
    
    allStrokes.forEach(stroke => {
        if (stroke.points.length < 1) return;
        
        outputCtx.beginPath();
        outputCtx.globalCompositeOperation = stroke.isEraser ? 'destination-out' : 'source-over';
        outputCtx.strokeStyle = stroke.color;
        outputCtx.lineWidth = stroke.size;
        outputCtx.lineCap = 'round';
        outputCtx.lineJoin = 'round';

        // Highlight hovered stroke (check both hands' per-hand hover targets)
        const isAnyDragging = handStates['Left'].dragState.isDragging || handStates['Right'].dragState.isDragging;
        const isHoveredByAny = stroke === handStates['Left'].hoveredStroke || stroke === handStates['Right'].hoveredStroke;
        if (isHoveredByAny && !isAnyDragging) {
            outputCtx.shadowBlur = 20;
            outputCtx.shadowColor = stroke.color;
        } else {
            outputCtx.shadowBlur = 0;
        }
        
        const first = stroke.points[0];
        outputCtx.moveTo(first.x, first.y);
        
        for (let i = 1; i < stroke.points.length; i++) {
            outputCtx.lineTo(stroke.points[i].x, stroke.points[i].y);
        }
        outputCtx.stroke();
    });
    
    outputCtx.globalCompositeOperation = 'source-over'; // Reset
}

/**
 * Calculates the bounding box of a stroke.
 */
function updateStrokeBounds(stroke) {
    if (stroke.points.length === 0) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    stroke.points.forEach(p => {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
    });
    const padding = stroke.size / 2 + 10;
    stroke.bounds = {
        x: minX - padding,
        y: minY - padding,
        w: (maxX - minX) + padding * 2,
        h: (maxY - minY) + padding * 2
    };
}

// Set up UI Elements
document.getElementById('start-btn').addEventListener('click', () => {
    const instructions = document.getElementById('instructions');
    instructions.style.opacity = '0';
    instructions.style.transform = 'translate(-50%, -60%) scale(0.95)';
    setTimeout(() => instructions.style.display = 'none', 500);
});

// Fullscreen
document.getElementById('fullscreen-btn').addEventListener('click', () => {
    if (!document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(err => {
            console.error(`Error attempting to enable fullscreen: ${err.message}`);
        });
    } else {
        document.exitFullscreen();
    }
});

// Color & Size selection logic
document.querySelectorAll('.color-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
        document.querySelectorAll('.color-btn').forEach(b => {
            b.classList.remove('ring-2', 'ring-white', 'ring-offset-2', 'ring-offset-gray-800', 'active-color');
        });
        e.target.classList.add('ring-2', 'ring-white', 'ring-offset-2', 'ring-offset-gray-800', 'active-color');
        currentColor = e.target.dataset.color;
    });
});

document.querySelectorAll('.size-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
        document.querySelectorAll('.size-btn').forEach(b => {
            b.classList.remove('bg-gray-700/80', 'border', 'border-gray-600', 'active-size');
            b.querySelector('div').classList.remove('bg-white');
            b.querySelector('div').classList.add('bg-gray-400');
        });
        e.currentTarget.classList.add('bg-gray-700/80', 'border', 'border-gray-600', 'active-size');
        e.currentTarget.querySelector('div').classList.remove('bg-gray-400');
        e.currentTarget.querySelector('div').classList.add('bg-white');
        currentSize = parseInt(e.currentTarget.dataset.size);
    });
});

// Canvas Setup
function resizeCanvas() {
    videoCanvas.width = window.innerWidth;
    videoCanvas.height = window.innerHeight;
    
    // We need to save the current drawing before resizing
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = outputCanvas.width;
    tempCanvas.height = outputCanvas.height;
    tempCanvas.getContext('2d').drawImage(outputCanvas, 0, 0);
    
    outputCanvas.width = window.innerWidth;
    outputCanvas.height = window.innerHeight;
    
    // Restore
    outputCtx.drawImage(tempCanvas, 0, 0);
    
    // Set default styles
    outputCtx.lineCap = 'round';
    outputCtx.lineJoin = 'round';
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas(); // Initial call

// Basic Canvas Functions
/**
 * Saves the current stroke state (for vector-based undo/redo).
 * No longer needs snapshots as strokes are already stored.
 */
function saveState() {
    // Redo stack is cleared on new strokes (handled in onResults)
}

/**
 * Undoes the last stroke.
 */
function undo() {
    if (allStrokes.length > 0) {
        redoStack.push(allStrokes.pop());
        renderAllStrokes();
    }
}

/**
 * Redoes the last undone stroke.
 */
function redo() {
    if (redoStack.length > 0) {
        allStrokes.push(redoStack.pop());
        renderAllStrokes();
    }
}

/**
 * Clears all strokes.
 */
function clearCanvas() {
    allStrokes = [];
    redoStack = [];
    renderAllStrokes();
}document.getElementById('clear-btn').addEventListener('click', () => {
    // Adding button animation
    const btn = document.getElementById('clear-btn');
    btn.classList.add('scale-95');
    setTimeout(() => btn.classList.remove('scale-95'), 150);
    clearCanvas();
});

document.getElementById('undo-btn').addEventListener('click', () => {
    const btn = document.getElementById('undo-btn');
    btn.classList.add('scale-95');
    setTimeout(() => btn.classList.remove('scale-95'), 150);
    undo();
});

document.getElementById('redo-btn').addEventListener('click', () => {
    const btn = document.getElementById('redo-btn');
    btn.classList.add('scale-95');
    setTimeout(() => btn.classList.remove('scale-95'), 150);
    redo();
});

// Mode Toggle
document.getElementById('mode-toggle-btn').addEventListener('click', () => {
    trackingMode = trackingMode === 1 ? 2 : 1;
    const modeText = document.getElementById('mode-text');
    const modeIcon = document.getElementById('mode-toggle-btn').querySelector('i');
    
    if (trackingMode === 2) {
        modeText.innerText = '2 Hands';
        modeIcon.className = 'fas fa-hands text-purple-400 group-hover:scale-110 transition-transform';
    } else {
        modeText.innerText = '1 Hand';
        modeIcon.className = 'fas fa-hand-paper text-blue-400 group-hover:scale-110 transition-transform';
    }
    
    hands.setOptions({ 
        maxNumHands: trackingMode,
        selfieMode: true 
    });
    
    // Fully reset both hand states when switching modes
    Object.keys(handStates).forEach(side => {
        finalizeHandLoss(side);
        handStates[side].lastWristX = 0;
        handStates[side].lastWristY = 0;
        handStates[side].framesAbsent = 0;
        handStates[side].lastVelocity = 0;
    });
});

document.getElementById('save-btn').addEventListener('click', () => {
    const compositeCanvas = document.createElement('canvas');
    compositeCanvas.width = outputCanvas.width;
    compositeCanvas.height = outputCanvas.height;
    const ctx = compositeCanvas.getContext('2d');
    
    // Draw solid dark background
    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, 0, compositeCanvas.width, compositeCanvas.height);
    
    // Output canvas needs to be flipped back horizontally before saving since it's mirrored in CSS
    ctx.save();
    ctx.translate(compositeCanvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(outputCanvas, 0, 0);
    ctx.restore();

    const link = document.createElement('a');
    link.download = 'AirCanvas_Pro_' + new Date().getTime() + '.png';
    link.href = compositeCanvas.toDataURL('image/png');
    link.click();
});


// --- Gesture Recognition Math ---
function calcDistance(p1, p2) {
    return Math.sqrt(Math.pow(p1.x - p2.x, 2) + Math.pow(p1.y - p2.y, 2));
}

function getGesture(landmarks) {
    if (!landmarks) return 'IDLE';

    // Indices for landmarks
    const wrist = landmarks[0];
    const thumbTip = landmarks[4];
    const indexTip = landmarks[8];
    const middleTip = landmarks[12];
    const ringTip = landmarks[16];
    const pinkyTip = landmarks[20];
    
    const indexPIP = landmarks[6];
    const middlePIP = landmarks[10];
    const ringPIP = landmarks[14];
    const pinkyPIP = landmarks[18];

    // Check if fingers are extended
    const isIndexUp = indexTip.y < indexPIP.y;
    const isMiddleUp = middleTip.y < middlePIP.y;
    const isRingUp = ringTip.y < ringPIP.y;
    const isPinkyUp = pinkyTip.y < pinkyPIP.y;

    // Distance between thumb and index for pinching
    const thumbIndexDist = calcDistance(thumbTip, indexTip);
    const isPinching = thumbIndexDist < 0.05;

    // Drawing (Index to Thumb + Rest fingers open)
    if (isPinching && isMiddleUp && isRingUp && isPinkyUp) {
        return 'DRAW';
    }

    // Swipe Potential (Index + Middle)
    if (isIndexUp && isMiddleUp && !isRingUp && !isPinkyUp) {
        return 'SWIPE_PENDING';
    }
    
    // Pinky up only (Eraser)
    if (!isIndexUp && !isMiddleUp && !isRingUp && isPinkyUp) {
        return 'ERASE';
    }

    // Fist (Drag) - All fingers down
    if (!isIndexUp && !isMiddleUp && !isRingUp && !isPinkyUp) {
        return 'DRAG';
    }

    // Fallback IDLE
    return 'IDLE';
}

/**
 * Debounces gesture recognition. A gesture must persist for
 * GESTURE_DEBOUNCE_FRAMES consecutive frames to become confirmed.
 * Prevents single-frame glitches from breaking active strokes.
 */
function getConfirmedGesture(state, rawGesture) {
    if (rawGesture === state.gestureBuffer) {
        state.gestureBufferCount++;
    } else {
        state.gestureBuffer = rawGesture;
        state.gestureBufferCount = 1;
    }
    
    if (state.gestureBufferCount >= GESTURE_DEBOUNCE_FRAMES) {
        state.confirmedGesture = rawGesture;
    }
    
    return state.confirmedGesture;
}

/**
 * Computes adaptive smoothing based on hand velocity.
 * Still hands → heavy smoothing (less jitter).
 * Fast hands → light smoothing (more responsive).
 */
function computeAdaptiveSmoothing(state, targetX, targetY) {
    const dx = targetX - state.smoothedX;
    const dy = targetY - state.smoothedY;
    const velocity = Math.sqrt(dx * dx + dy * dy);
    
    // Smooth velocity itself to avoid jitter in the smoothing factor
    state.lastVelocity = state.lastVelocity * 0.8 + velocity * 0.2;
    
    // Map velocity (0–60px range) to smoothing factor — wider range for smoother ramp
    const t = Math.min(state.lastVelocity / 60, 1);
    return SMOOTHING_MIN + t * (SMOOTHING_MAX - SMOOTHING_MIN);
}

/**
 * Applies position history averaging (ring buffer) for extra jitter suppression.
 * Returns the averaged position after adding the new point.
 */
function applyPositionHistory(state, x, y) {
    state.posHistory.push({ x, y });
    if (state.posHistory.length > state.posHistoryMax) {
        state.posHistory.shift();
    }
    // Weighted average: more recent = heavier weight
    let totalW = 0, avgX = 0, avgY = 0;
    for (let i = 0; i < state.posHistory.length; i++) {
        const w = i + 1; // linear weight
        avgX += state.posHistory[i].x * w;
        avgY += state.posHistory[i].y * w;
        totalW += w;
    }
    return { x: avgX / totalW, y: avgY / totalW };
}

/**
 * Stabilizes hand identity across frames by comparing wrist positions.
 * Prevents MediaPipe's label-swapping bug where Left/Right flicker.
 */
function stabilizeHandIdentities(results) {
    const mapping = {};
    
    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
        return mapping;
    }
    
    if (results.multiHandLandmarks.length === 1) {
        const rawLabel = results.multiHandedness[0].label;
        const label = rawLabel.toLowerCase().includes('right') ? 'Right' : 'Left';
        const wrist = results.multiHandLandmarks[0][0];
        const wx = wrist.x * outputCanvas.width;
        const wy = wrist.y * outputCanvas.height;
        
        const otherLabel = label === 'Right' ? 'Left' : 'Right';
        const sameState = handStates[label];
        const otherState = handStates[otherLabel];
        
        if (sameState.lastWristX !== 0 && otherState.lastWristX !== 0) {
            const distToSame = Math.sqrt((wx - sameState.lastWristX) ** 2 + (wy - sameState.lastWristY) ** 2);
            const distToOther = Math.sqrt((wx - otherState.lastWristX) ** 2 + (wy - otherState.lastWristY) ** 2);
            
            if (distToOther < distToSame * 0.5 && distToOther < HAND_SWAP_DISTANCE_THRESHOLD * outputCanvas.width) {
                mapping[0] = otherLabel;
                return mapping;
            }
        }
        
        mapping[0] = label;
        return mapping;
    }
    
    // Two hands: compare assignment permutations
    const labels = results.multiHandedness.map(h =>
        h.label.toLowerCase().includes('right') ? 'Right' : 'Left'
    );
    
    const wrists = results.multiHandLandmarks.map(lm => ({
        x: lm[0].x * outputCanvas.width,
        y: lm[0].y * outputCanvas.height
    }));
    
    // If MediaPipe assigned the same label to both, force-split by X position
    if (labels[0] === labels[1]) {
        if (wrists[0].x > wrists[1].x) {
            mapping[0] = 'Right';
            mapping[1] = 'Left';
        } else {
            mapping[0] = 'Left';
            mapping[1] = 'Right';
        }
        return mapping;
    }
    
    // Check spatial consistency against last known positions
    const leftState = handStates['Left'];
    const rightState = handStates['Right'];
    
    if (leftState.lastWristX !== 0 && rightState.lastWristX !== 0) {
        const costOriginal =
            Math.sqrt((wrists[0].x - handStates[labels[0]].lastWristX) ** 2 + (wrists[0].y - handStates[labels[0]].lastWristY) ** 2) +
            Math.sqrt((wrists[1].x - handStates[labels[1]].lastWristX) ** 2 + (wrists[1].y - handStates[labels[1]].lastWristY) ** 2);
        
        const swapped = [labels[1], labels[0]];
        const costSwapped =
            Math.sqrt((wrists[0].x - handStates[swapped[0]].lastWristX) ** 2 + (wrists[0].y - handStates[swapped[0]].lastWristY) ** 2) +
            Math.sqrt((wrists[1].x - handStates[swapped[1]].lastWristX) ** 2 + (wrists[1].y - handStates[swapped[1]].lastWristY) ** 2);
        
        if (costSwapped < costOriginal * 0.6) {
            mapping[0] = swapped[0];
            mapping[1] = swapped[1];
            return mapping;
        }
    }
    
    mapping[0] = labels[0];
    mapping[1] = labels[1];
    return mapping;
}

/**
 * Gracefully finalizes any active operations on a hand that has been lost.
 */
function finalizeHandLoss(side) {
    const state = handStates[side];
    if (state.isDrawing) {
        state.isDrawing = false;
        state.activeStroke = null;
    }
    if (state.dragState.isDragging) {
        if (state.dragState.isOverTrash && state.dragState.selectedStroke) {
            allStrokes = allStrokes.filter(s => s !== state.dragState.selectedStroke);
        }
        state.dragState.isDragging = false;
        state.dragState.dragConfirmed = false;
        state.dragState.selectedStroke = null;
        state.dragState.originalPoints = null;
        state.dragState.isOverTrash = false;
        renderAllStrokes();
    }
    state.confirmedGesture = 'IDLE';
    state.gestureBuffer = 'IDLE';
    state.gestureBufferCount = 0;
    state.hoveredStroke = null;
    state.swipeStartTime = 0;
    state.swipeTriggered = false;
    state.posHistory = []; // Clear jitter buffer on hand loss
}

function updateFPS() {
    frameCount++;
    const now = performance.now();
    if (now - lastFrameTime >= 1000) {
        fpsCounter.innerText = `${frameCount} FPS`;
        frameCount = 0;
        lastFrameTime = now;
    }
}

// Draw a stylized glowing cursor
function drawCursor(ctx, x, y, size, color, isEraser = false) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, size, 0, 2 * Math.PI);
    
    if (isEraser) {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
        ctx.strokeStyle = 'rgba(255, 100, 100, 0.8)';
        ctx.lineWidth = 2;
    } else {
        ctx.fillStyle = color;
        ctx.shadowColor = color;
        ctx.shadowBlur = 10;
        ctx.strokeStyle = 'white';
        ctx.lineWidth = 2;
    }
    
    ctx.fill();
    ctx.stroke();
    ctx.restore();
}

// MediaPipe Callbacks
function onResults(results) {
    updateFPS();

    // Clear video canvas for this frame
    videoCtx.save();
    videoCtx.clearRect(0, 0, videoCanvas.width, videoCanvas.height);
    
    // Draw raw video to video_canvas
    videoCtx.drawImage(results.image, 0, 0, videoCanvas.width, videoCanvas.height);

    let activeGestures = [];

    if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
        // Stabilize hand identities to prevent label swapping
        const identityMap = stabilizeHandIdentities(results);
        const processedHands = new Set();

        results.multiHandLandmarks.forEach((landmarks, index) => {
            if (!results.multiHandedness || !results.multiHandedness[index]) return;
            
            // Use stabilized identity instead of raw MediaPipe label
            const handedness = identityMap[index];
            if (!handedness) return;
            
            // Prevent processing the same hand label twice in one frame
            if (processedHands.has(handedness)) return;
            processedHands.add(handedness);
            
            const state = handStates[handedness];
            if (!state) return;
            
            // Update wrist tracking for identity stabilization
            const wrist = landmarks[0];
            state.lastWristX = wrist.x * outputCanvas.width;
            state.lastWristY = wrist.y * outputCanvas.height;
            state.framesAbsent = 0; // Hand is present
            
            // Draw skeleton if available
            const handColor = handedness === 'Right' ? '#3b82f6' : '#a855f7';
            if (typeof drawConnectors !== 'undefined' && typeof HAND_CONNECTIONS !== 'undefined') {
                drawConnectors(videoCtx, landmarks, HAND_CONNECTIONS, {
                    color: `${handColor}88`,
                    lineWidth: 4
                });
            }

            // Custom landmark drawing for "premium" look
            landmarks.forEach((lm, i) => {
                const isTip = [4, 8, 12, 16, 20].includes(i);
                const x = lm.x * videoCanvas.width;
                const y = lm.y * videoCanvas.height;
                
                videoCtx.beginPath();
                videoCtx.arc(x, y, isTip ? 4 : 2, 0, 2 * Math.PI);
                videoCtx.fillStyle = isTip ? 'white' : handColor;
                if (isTip) {
                    videoCtx.shadowBlur = 10;
                    videoCtx.shadowColor = 'white';
                } else {
                    videoCtx.shadowBlur = 0;
                }
                videoCtx.fill();
            });

            // Debounced gesture recognition
            const rawGesture = getGesture(landmarks);
            state.currentGesture = rawGesture;
            const gesture = getConfirmedGesture(state, rawGesture);
            activeGestures.push(gesture);

            // Coordinate conversion
            const indexTip = landmarks[8];
            const rawTargetX = indexTip.x * outputCanvas.width;
            const rawTargetY = indexTip.y * outputCanvas.height;

            // Apply position history averaging for jitter suppression
            const averaged = applyPositionHistory(state, rawTargetX, rawTargetY);
            const targetX = averaged.x;
            const targetY = averaged.y;

            // Adaptive smoothing based on hand velocity
            const smoothingFactor = computeAdaptiveSmoothing(state, targetX, targetY);
            state.smoothedX += (targetX - state.smoothedX) * smoothingFactor;
            state.smoothedY += (targetY - state.smoothedY) * smoothingFactor;
            
            // Clamp to canvas bounds
            state.smoothedX = Math.max(0, Math.min(outputCanvas.width, state.smoothedX));
            state.smoothedY = Math.max(0, Math.min(outputCanvas.height, state.smoothedY));

            // Update separate drag-smoothed position (heavier smoothing for drag stability)
            state.dragSmoothedX += (targetX - state.dragSmoothedX) * DRAG_SMOOTHING;
            state.dragSmoothedY += (targetY - state.dragSmoothedY) * DRAG_SMOOTHING;
            state.dragSmoothedX = Math.max(0, Math.min(outputCanvas.width, state.dragSmoothedX));
            state.dragSmoothedY = Math.max(0, Math.min(outputCanvas.height, state.dragSmoothedY));

            // --- PER-HAND HOVER DETECTION ---
            if (!state.dragState.isDragging) {
                const hx = state.smoothedX;
                const hy = state.smoothedY;
                // Identify stroke NOT already being dragged or hovered by the other hand
                const otherHand = handedness === 'Right' ? 'Left' : 'Right';
                const otherDragged = handStates[otherHand].dragState.selectedStroke;
                const otherHovered = handStates[otherHand].hoveredStroke;

                state.hoveredStroke = [...allStrokes].reverse().find(s => {
                    if (s === otherDragged) return false;
                    if (s === otherHovered) return false; // Don't fight over same stroke
                    if (!s.bounds) updateStrokeBounds(s);
                    if (hx < s.bounds.x || hx > s.bounds.x + s.bounds.w ||
                        hy < s.bounds.y || hy > s.bounds.y + s.bounds.h) return false;
                    return getDistanceToStroke(hx, hy, s) < 40;
                }) || null;
            }

            // Handle Gestures
            if (gesture === 'DRAW' || gesture === 'ERASE') {
                if (!state.isDrawing) {
                    state.isDrawing = true;
                    state.activeStroke = {
                        points: [{x: state.smoothedX, y: state.smoothedY}],
                        color: currentColor,
                        size: gesture === 'ERASE' ? currentSize * 3 : currentSize,
                        isEraser: gesture === 'ERASE',
                        bounds: null
                    };
                    allStrokes.push(state.activeStroke);
                    redoStack = []; 
                } else {
                    state.activeStroke.points.push({x: state.smoothedX, y: state.smoothedY});
                    updateStrokeBounds(state.activeStroke);
                }
                renderAllStrokes();
                
                const cursorColor = gesture === 'ERASE' ? null : currentColor;
                drawCursor(videoCtx, targetX, targetY, (state.activeStroke.size)/2 + 2, cursorColor, gesture === 'ERASE');
            } 
            else if (gesture === 'DRAG') {
                state.isDrawing = false;
                // Mutual exclusion: don't grab a stroke already being dragged by the other hand
                const otherHandDrag = handStates[handedness === 'Right' ? 'Left' : 'Right'].dragState;
                if (!state.dragState.isDragging && state.hoveredStroke && state.hoveredStroke !== otherHandDrag.selectedStroke) {
                    state.dragState.isDragging = true;
                    state.dragState.dragConfirmed = false; // Not yet past dead zone
                    state.dragState.selectedStroke = state.hoveredStroke;
                    state.dragState.startX = state.dragSmoothedX;
                    state.dragState.startY = state.dragSmoothedY;
                    state.dragState.originalPoints = state.hoveredStroke.points.map(p => ({...p}));
                }

                if (state.dragState.isDragging && state.dragState.selectedStroke) {
                    // Use drag-smoothed coordinates for extra stability
                    const dx = state.dragSmoothedX - state.dragState.startX;
                    const dy = state.dragSmoothedY - state.dragState.startY;

                    // Dead-zone: don't actually move until movement exceeds threshold
                    if (!state.dragState.dragConfirmed) {
                        const dist = Math.sqrt(dx * dx + dy * dy);
                        if (dist >= DRAG_DEAD_ZONE) {
                            state.dragState.dragConfirmed = true;
                            // Reset start to current position so first visible move is clean
                            state.dragState.startX = state.dragSmoothedX;
                            state.dragState.startY = state.dragSmoothedY;
                        }
                    }

                    if (state.dragState.dragConfirmed) {
                        const confirmedDx = state.dragSmoothedX - state.dragState.startX;
                        const confirmedDy = state.dragSmoothedY - state.dragState.startY;

                        state.dragState.selectedStroke.points = state.dragState.originalPoints.map(p => ({
                            x: p.x + confirmedDx,
                            y: p.y + confirmedDy
                        }));
                        updateStrokeBounds(state.dragState.selectedStroke);
                    }
                    renderAllStrokes();

                    // Check if over trash zone
                    const trashZone = document.getElementById('trash-zone');
                    const trashRect = trashZone.getBoundingClientRect();
                    // Add padding to make it easier to hit
                    const padding = 20;
                    if (targetX >= trashRect.left - padding && targetX <= trashRect.right + padding &&
                        targetY >= trashRect.top - padding && targetY <= trashRect.bottom + padding) {
                        
                        state.dragState.isOverTrash = true;
                        
                        // Highlight trash zone
                        trashZone.classList.add('scale-125', 'bg-red-500/80', 'border-red-500');
                        trashZone.classList.remove('bg-gray-900/60', 'opacity-50', 'border-gray-700/50');
                        const icon = trashZone.querySelector('i');
                        const text = trashZone.querySelector('span');
                        icon.classList.add('text-white');
                        icon.classList.remove('text-gray-400');
                        text.classList.add('text-white');
                        text.classList.remove('text-gray-400');

                        // Make stroke semi-transparent
                        videoCtx.save();
                        const b = state.dragState.selectedStroke.bounds;
                        if (b) {
                            videoCtx.fillStyle = 'rgba(239, 68, 68, 0.3)'; // Red tint
                            videoCtx.fillRect(b.x, b.y, b.w, b.h);
                        }
                        videoCtx.restore();

                    } else {
                        state.dragState.isOverTrash = false;
                        
                        // Reset trash zone to normal visible state (if still dragging)
                        trashZone.classList.remove('scale-125', 'bg-red-500/80', 'border-red-500');
                        trashZone.classList.add('bg-gray-900/60', 'opacity-50', 'border-gray-700/50');
                        const icon = trashZone.querySelector('i');
                        const text = trashZone.querySelector('span');
                        icon.classList.remove('text-white');
                        icon.classList.add('text-gray-400');
                        text.classList.remove('text-white');
                        text.classList.add('text-gray-400');
                    }

                    // Draw Selection Box on Video Preview (Hand-specific color)
                    const b = state.dragState.selectedStroke.bounds;
                    if (b) {
                        videoCtx.save();
                        videoCtx.setLineDash([8, 8]);
                        videoCtx.strokeStyle = state.dragState.isOverTrash ? 'rgba(239, 68, 68, 0.9)' : (handedness === 'Right' ? 'rgba(59, 130, 246, 0.7)' : 'rgba(168, 85, 247, 0.7)');
                        videoCtx.lineWidth = 4;
                        videoCtx.strokeRect(b.x, b.y, b.w, b.h);
                        videoCtx.fillStyle = state.dragState.isOverTrash ? 'rgba(239, 68, 68, 0.1)' : 'rgba(255, 255, 255, 0.05)';
                        videoCtx.fillRect(b.x, b.y, b.w, b.h);
                        videoCtx.fillStyle = 'white';
                        videoCtx.font = 'bold 14px Inter';
                        videoCtx.fillText(state.dragState.isOverTrash ? 'DELETE' : `${handedness.toUpperCase()} GRAB`, b.x + 10, b.y + 25);
                        videoCtx.restore();
                    }
                }

                // Dragging Cursor
                drawCursor(videoCtx, targetX, targetY, 20, 'rgba(255, 255, 255, 0.2)', false);
                videoCtx.fillStyle = 'white';
                videoCtx.font = '24px "Font Awesome 6 Free"';
                videoCtx.fontWeight = '900';
                videoCtx.fillText('\uf256', targetX - 12, targetY + 8); 
            }
            else {
                // If IDLE, we still render to show hover glow
                if (!state.isDrawing && !state.dragState.isDragging) {
                    renderAllStrokes();
                }

                // Reset drawing state for this hand
                if (state.isDrawing) {
                    state.isDrawing = false;
                    state.activeStroke = null;
                }

                // End drag if it was active
                if (state.dragState.isDragging && gesture !== 'DRAG') {
                    if (state.dragState.isOverTrash && state.dragState.selectedStroke) {
                        // Delete the stroke
                        allStrokes = allStrokes.filter(s => s !== state.dragState.selectedStroke);
                        renderAllStrokes();
                    }

                    state.dragState.isDragging = false;
                    state.dragState.selectedStroke = null;
                    state.dragState.originalPoints = null;
                    state.dragState.isOverTrash = false;
                }

                drawCursor(videoCtx, targetX, targetY, 4, 'rgba(255,255,255,0.5)');
            }

            // --- HAND-SPECIFIC SWIPES (Undo/Redo with reduced sensitivity) ---
            if (gesture === 'SWIPE_PENDING') {
                if (!state.swipeTriggered && swipeCooldown === 0) {
                    if (state.swipeStartTime === 0) {
                        state.swipeStartX = state.smoothedX;
                        state.swipeStartY = state.smoothedY;
                        state.swipeStartTime = performance.now();
                    } else {
                        const dt = performance.now() - state.swipeStartTime;
                        const dx = state.smoothedX - state.swipeStartX;
                        const dy = Math.abs(state.smoothedY - state.swipeStartY);
                        
                        // Stricter swipe detection: must be fast, far enough, and predominantly horizontal
                        if (dt < SWIPE_MAX_TIME && Math.abs(dx) > SWIPE_MIN_DISTANCE && dy < SWIPE_MAX_Y_DRIFT) { 
                            if (handedness === 'Right') {
                                // Right hand swipe = Undo
                                undo();
                                const btn = document.getElementById('undo-btn');
                                btn.classList.add('bg-blue-600', 'scale-110');
                                setTimeout(() => btn.classList.remove('bg-blue-600', 'scale-110'), 200);
                            } else {
                                // Left hand swipe = Redo
                                redo();
                                const btn = document.getElementById('redo-btn');
                                btn.classList.add('bg-purple-600', 'scale-110');
                                setTimeout(() => btn.classList.remove('bg-purple-600', 'scale-110'), 200);
                            }
                            state.swipeTriggered = true;
                            swipeCooldown = SWIPE_COOLDOWN_FRAMES; // Prevent rapid-fire
                        } else if (dt > SWIPE_MAX_TIME) {
                            // Reset detection window
                            state.swipeStartX = state.smoothedX;
                            state.swipeStartY = state.smoothedY;
                            state.swipeStartTime = performance.now();
                        }
                    }
                }
            } else {
                state.swipeStartTime = 0;
                state.swipeTriggered = false;
            }
        });

        // Global Action: Dual-Hand Clap to Clear
        if (results.multiHandLandmarks.length === 2 && clearCooldown === 0) {
            const wrist1 = results.multiHandLandmarks[0][0];
            const wrist2 = results.multiHandLandmarks[1][0];
            const dist = calcDistance(wrist1, wrist2);
            
            if (dist < 0.1) {
                clearCanvas();
                clearCooldown = 40;
                const btn = document.getElementById('clear-btn');
                btn.classList.add('bg-red-500', 'scale-110');
                setTimeout(() => btn.classList.remove('bg-red-500', 'scale-110'), 200);
                activeGestures.push('CLAP_CLEAR');
            }
        }

        // Finalize active gestures for UI
        activeGestures = [...new Set(activeGestures)]; // Unique
        
        // Update Status UI
        const primaryGesture = activeGestures[0];
        statusText.innerText = trackingMode === 1 ? `Mode: ${primaryGesture}` : `Dual Mode: ${activeGestures.join(' + ')}`;
        
        // --- Visual Notations (Screen Glows) ---
        const uiLayer = document.getElementById('ui-layer');
        uiLayer.classList.remove('notation-draw', 'notation-drag', 'notation-swipe');
        
        if (activeGestures.includes('DRAW')) {
            uiLayer.classList.add('notation-draw');
            uiLayer.style.setProperty('--brush-color', currentColor + '66'); // 40% opacity
            statusDot.className = 'w-2.5 h-2.5 rounded-full bg-blue-500 shadow-[0_0_8px_rgba(59,130,246,0.8)]';
        }
        else if (activeGestures.includes('ERASE')) {
            statusDot.className = 'w-2.5 h-2.5 rounded-full bg-pink-500 shadow-[0_0_8px_rgba(236,72,153,0.8)]';
        }
        else if (activeGestures.includes('DRAG')) {
            uiLayer.classList.add('notation-drag');
            statusDot.className = 'w-2.5 h-2.5 rounded-full bg-yellow-400 shadow-[0_0_8px_rgba(250,204,21,0.8)]';
        }
        else if (activeGestures.includes('SWIPE_PENDING')) {
            uiLayer.classList.add('notation-swipe');
            statusDot.className = 'w-2.5 h-2.5 rounded-full bg-yellow-400 shadow-[0_0_8px_rgba(250,204,21,0.8)]';
        }
        else if (activeGestures.includes('CLAP_CLEAR')) {
            statusDot.className = 'w-2.5 h-2.5 rounded-full bg-red-600 shadow-[0_0_12px_rgba(239,68,68,1)] animate-ping';
        }
        else statusDot.className = 'w-2.5 h-2.5 rounded-full bg-gray-500';

        // Cooldown decrements
        if (undoCooldown > 0) undoCooldown--;
        if (clearCooldown > 0) clearCooldown--;
        if (swipeCooldown > 0) swipeCooldown--;

        // Manage Trash Zone Base Visibility
        const isAnyDragging = handStates['Left'].dragState.isDragging || handStates['Right'].dragState.isDragging;
        const trashZone = document.getElementById('trash-zone');
        if (isAnyDragging) {
            trashZone.classList.remove('-bottom-24', 'opacity-0');
            trashZone.classList.add('bottom-8');
            // the opacity-50 is handled by hover logic, but ensure it's not opacity-0
        } else {
            trashZone.classList.remove('bottom-8', 'opacity-50', 'scale-125', 'bg-red-500/80', 'border-red-500');
            trashZone.classList.add('-bottom-24', 'opacity-0', 'bg-gray-900/60', 'border-gray-700/50');
            const icon = trashZone.querySelector('i');
            const text = trashZone.querySelector('span');
            icon.classList.remove('text-white');
            icon.classList.add('text-gray-400');
            text.classList.remove('text-white');
            text.classList.add('text-gray-400');
        }

        // Handle grace period for hands NOT seen this frame
        Object.keys(handStates).forEach(side => {
            if (!processedHands.has(side)) {
                handStates[side].framesAbsent++;
                if (handStates[side].framesAbsent >= HAND_LOSS_GRACE_FRAMES) {
                    finalizeHandLoss(side);
                }
            }
        });

    } else {
        statusText.innerText = 'Hand not detected';
        statusDot.className = 'w-2.5 h-2.5 rounded-full bg-yellow-500 animate-pulse shadow-[0_0_8px_rgba(234,179,8,0.8)]';
        // Graceful hand loss for both hands
        Object.keys(handStates).forEach(side => {
            handStates[side].framesAbsent++;
            if (handStates[side].framesAbsent >= HAND_LOSS_GRACE_FRAMES) {
                finalizeHandLoss(side);
            }
        });
    }
    videoCtx.restore();
}

// Setup MediaPipe Hands
const hands = new Hands({locateFile: (file) => {
  return `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`;
}});

hands.setOptions({
  maxNumHands: 2,
  modelComplexity: 1,
  minDetectionConfidence: 0.7, // Lower detection to find hands easier
  minTrackingConfidence: 0.85, // Higher tracking to keep them stable
  selfieMode: true
});

hands.onResults(onResults);

// Start Webcam
const camera = new Camera(videoElement, {
  onFrame: async () => {
    try {
        await hands.send({image: videoElement});
    } catch (e) {
        console.error("Hands send error:", e);
    }
  },
  width: 1280,
  height: 720,
  facingMode: 'user'
});

statusText.innerText = 'Initializing Camera...';

// Loader text animation
const loaderText = document.getElementById('loader-text');
const loadingPhrases = [
    "Loading Neural Engine...",
    "Calibrating Computer Vision...",
    "Initializing Hand Tracking...",
    "Preparing Canvas...",
    "Starting Camera..."
];
let phraseIndex = 0;
const phraseInterval = setInterval(() => {
    phraseIndex = (phraseIndex + 1) % loadingPhrases.length;
    if(loaderText) loaderText.innerText = loadingPhrases[phraseIndex];
}, 1200);

function hideLoader() {
    clearInterval(phraseInterval);
    const loader = document.getElementById('loader-overlay');
    if (loader) {
        loader.style.opacity = '0';
        loader.style.pointerEvents = 'none';
        loader.style.transform = 'scale(1.05)';
        setTimeout(() => loader.remove(), 1000);
    }
}

camera.start().then(() => {
    console.log("Camera started successfully.");
    statusText.innerText = 'Ready. Bring hand in view.';
    statusDot.className = 'w-2.5 h-2.5 rounded-full bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.8)]';
    hideLoader();
}).catch(err => {
    statusText.innerText = 'Camera Error. Check permissions.';
    statusDot.className = 'w-2.5 h-2.5 rounded-full bg-red-500';
    console.error("Camera start error:", err);
    if(loaderText) {
        loaderText.innerText = "Camera Access Required";
        loaderText.classList.add('text-red-400');
    }
    setTimeout(() => {
        alert('Please allow camera access to use AirCanvas Pro.');
        hideLoader();
    }, 500);
});

// Initial clear to set up the empty state
setTimeout(() => {
    clearCanvas();
    console.log("AirCanvas Pro script fully loaded.");
}, 500);
