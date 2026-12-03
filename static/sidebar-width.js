const divider = document.querySelector('#resize-side');
const shell = document.querySelector('.shell');
const minimum = Number(divider.getAttribute('aria-valuemin'));
const maximum = Number(divider.getAttribute('aria-valuemax'));
const defaultWidth = 252;
const storageKey = 'yangteams.sidebarWidth';
let width = defaultWidth;
let drag = null;

function resize(value) {
    width = Math.round(Math.max(minimum, Math.min(maximum, value)));
    shell.style.setProperty('--sidebar-width', width + 'px');
    divider.setAttribute('aria-valuenow', String(width));
}

function save() {
    try { localStorage.setItem(storageKey, String(width)); } catch {}
}

export function setSidebarWidth(value) {
    if (Number.isFinite(value)) {
        resize(value);
        save();
    }
    return width;
}

try {
    const stored = Number(localStorage.getItem(storageKey));
    if (stored >= minimum && stored <= maximum) resize(stored);
} catch {}

divider.addEventListener('keydown', event => {
    const values = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: minimum, End: maximum };
    if (!Object.hasOwn(values, event.key)) return;
    event.preventDefault();
    resize(values[event.key]);
    save();
});

divider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    drag = { id: event.pointerId, x: event.clientX, width };
    divider.setPointerCapture(event.pointerId);
});

divider.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resize(drag.width + event.clientX - drag.x);
});

divider.addEventListener('lostpointercapture', () => {
    if (drag) save();
    drag = null;
});
