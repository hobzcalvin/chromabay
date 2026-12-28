#pragma once
// USB matrix output: a "LOY SPACE" 32x32 LED matrix on the ESP32-S3's own USB port, with the S3
// as the USB host. The matrix keeps its stock firmware; usb_matrix_protocol.h has its commands.
//
// Like a network strip, it is one more LED bus: the renderer writes pixels into UsbMatrixBus and
// Show() hands the frame to a task that owns the USB side. If the link is slower than the
// renderer, frames are skipped, never queued, and rendering never waits for USB.
//
// The S3 has one USB port, shared with its serial / flashing port. At boot the task lets go of the
// wires and looks for the matrix's D+ pull-up. With the matrix there, or nothing at all, it takes
// the port over as host until a restart; with a computer there, it stays a serial port and waits. (With USB taken, firmware updates go over WiFi or Bluetooth;
// holding BOOT through a reset always gets USB flashing back.)
#include <Arduino.h>
#include <NeoPixelBus.h>
#include <atomic>

#if CONFIG_IDF_TARGET_ESP32S3
#define USB_MATRIX_ENABLED 1
#include "usb/usb_host.h"
#include "soc/rtc_cntl_struct.h"
#include "soc/usb_struct.h"
#include "soc/usb_serial_jtag_struct.h"
#include "usb_matrix_protocol.h"

namespace UsbMatrix {

// Which side of the chip has the USB port outlives a restart (only a power cycle or the reset pin
// clears it). Call at boot: it starts out as the serial port again, so a computer is noticed.
inline void serialPortBack() {
    if (!RTCCNTL.usb_conf.sw_hw_usb_phy_sel || !RTCCNTL.usb_conf.sw_usb_phy_sel) return;
    // usb_phy_ll_int_jtag_enable() (that header doesn't compile as C++).
    USB_SERIAL_JTAG.conf0.phy_sel = 0;
    USB_SERIAL_JTAG.conf0.pad_pull_override = 0;
    USB_SERIAL_JTAG.conf0.dp_pullup = 1;
    USB_SERIAL_JTAG.conf0.usb_pad_enable = 1;
    RTCCNTL.usb_conf.sw_usb_phy_sel = 0;
}

class Driver {
public:
    static Driver& get() { static Driver d; return d; }

    // Take pictures from a bus. False when there's no memory for the driver.
    bool start() {
        if (!_mem) {
            _mem = new (std::nothrow) Memory;
            if (!_mem) return false;
            _lock = xSemaphoreCreateMutex();
        }
        _wanted = true;
        if (!_task && xTaskCreatePinnedToCore([](void* d) { static_cast<Driver*>(d)->run(); }, "usb-matrix", 4096, this, 3, &_task, 0) != pdPASS) {
            _task = nullptr;
            return false;
        }
        return true;
    }
    // The bus is gone: hand the screen back to the matrix's own playlist.
    void stop() { _wanted = false; }

    void show(const uint8_t* px) {
        if (!_mem) return;
        xSemaphoreTake(_lock, portMAX_DELAY);
        memcpy(_mem->pending, px, sizeof(_mem->pending));
        xSemaphoreGive(_lock);
        _fresh = true;
        if (_streaming) usb_host_client_unblock(_client);
    }

    // For the app's status line.
    const char* status() const { return _status; }
    uint32_t frames() const { return _frames; }
    uint32_t refused() const { return _refused; }
    // The USB port's own register (HPRT), for finding wiring faults: bit 0 something attached,
    // bit 10 D+ high, bit 11 D- high, bit 12 power on. While it isn't a host: bit 31; how often
    // the last look at the bare wires saw D+ (bits 16-23) and D- (8-15) high; and the frames a
    // computer sent in the last 100 ms (0-7).
    uint32_t port() const { return _client ? USB0.hprt : 0x80000000u | _probe | _sofs; }
    // Why it last failed: the step, and what the USB transfers said.
    const char* why() const { return _why; }
    uint8_t fps() const { return _streaming ? _fps : 0; }

private:
    static const int SLOTS = 2;               // packets on their way at once
    static const uint32_t ACK_TIMEOUT_MS = 1000;

    struct Memory {
        uint8_t pending[PIXELS * 3] = {0};
        uint8_t frame[PIXELS * 3];
        Encoder encoder;
        ReplyParser replies;
    };
    struct Slot {
        usb_transfer_t* t = nullptr;
        bool onWire = false;                  // the USB transfer hasn't finished
        bool waiting = false;                 // the matrix hasn't answered
        uint16_t seq = 0;
        uint32_t sentMs = 0;
    };

    Memory* _mem = nullptr;
    SemaphoreHandle_t _lock = nullptr;
    TaskHandle_t _task = nullptr;
    std::atomic<bool> _wanted{false}, _fresh{false}, _streaming{false};
    const char* volatile _status = "starting";
    volatile uint32_t _frames = 0, _refused = 0;
    volatile uint8_t _fps = 0;

    // Everything below belongs to the task (the callbacks run inside its event calls).
    usb_host_client_handle_t _client = nullptr;
    usb_device_handle_t _dev = nullptr;
    uint8_t _newAddr = 0;
    bool _gone = false, _failed = false;
    uint8_t _intf = 0, _epIn = 0, _epOut = 0;
    Slot _slot[SLOTS];
    usb_transfer_t* _in = nullptr;
    usb_transfer_t* _ctl = nullptr;
    bool _inBusy = false, _ctlBusy = false;
    int _building = -1;
    uint16_t _seq = 0;
    bool _lastOk = false;
    uint8_t _misses = 0;
    uint32_t _lost = 0;
    char _why[96] = "";
    int _ctlStatus = -1, _inStatus = -1, _outStatus = -1;  // usb_transfer_status_t; -1 none yet
    uint32_t _heard = 0;                                   // bytes from the matrix
    volatile uint32_t _sofs = 0, _probe = 0;
    uint8_t _addr = 0;

    void say(const char* s) {
        if (_status == s) return;
        _status = s;
        Serial.printf("[USB matrix] %s\n", s);
    }

    void failed(const char* step, int code) {
        snprintf(_why, sizeof(_why), "%s %d, ctl %d, in %d, out %d, heard %u, lost %u, refused %u", step, code,
                 _ctlStatus, _inStatus, _outStatus, (unsigned)_heard, (unsigned)_lost, (unsigned)_refused);
        Serial.printf("[USB matrix] failed: %s\n", _why);
    }

    // ---- USB events ----------------------------------------------------------------------
    void pump(uint32_t waitMs) {
        uint32_t flags;
        usb_host_lib_handle_events(0, &flags);
        usb_host_client_handle_events(_client, pdMS_TO_TICKS(waitMs));
    }
    static void onEvent(const usb_host_client_event_msg_t* m, void* arg) {
        Driver* d = static_cast<Driver*>(arg);
        if (m->event == USB_HOST_CLIENT_EVENT_NEW_DEV) d->_newAddr = m->new_dev.address;
        else if (m->event == USB_HOST_CLIENT_EVENT_DEV_GONE) d->_gone = true;
    }
    static void onOut(usb_transfer_t* t) {
        Driver* d = static_cast<Driver*>(t->context);
        for (Slot& s : d->_slot) if (s.t == t) s.onWire = false;
        d->_outStatus = t->status;
        if (t->status != USB_TRANSFER_STATUS_COMPLETED) d->_failed = true;
    }
    static void onCtl(usb_transfer_t* t) {
        Driver* d = static_cast<Driver*>(t->context);
        d->_ctlBusy = false;
        d->_ctlStatus = t->status;
    }
    static void onIn(usb_transfer_t* t) {
        Driver* d = static_cast<Driver*>(t->context);
        d->_inBusy = false;
        d->_inStatus = t->status;
        if (t->status != USB_TRANSFER_STATUS_COMPLETED) { d->_failed = true; return; }
        d->_heard += t->actual_num_bytes;
        d->_mem->replies.feed(t->data_buffer, t->actual_num_bytes, [d](uint16_t seq, bool ok) {
            for (Slot& s : d->_slot) {
                if (!s.waiting || s.seq != seq) continue;
                s.waiting = false;
                d->_misses = 0;
                d->_lastOk = ok;
                if (!ok) d->_refused = d->_refused + 1;
            }
        });
        d->listen();
    }
    void listen() {
        if (_gone || _failed) return;
        _inBusy = usb_host_transfer_submit(_in) == ESP_OK;
        if (!_inBusy) _failed = true;
    }

    bool broken() const { return _gone || _failed; }

    // ---- Sending -------------------------------------------------------------------------
    // Wait for a slot whose packet has been answered. -1 when the link is broken.
    int freeSlot() {
        for (;;) {
            if (broken()) return -1;
            for (int i = 0; i < SLOTS; i++) {
                Slot& s = _slot[i];
                if (s.waiting && !s.onWire && millis() - s.sentMs > ACK_TIMEOUT_MS) {
                    s.waiting = false;
                    _lost++;                    // it may not have been drawn
                    if (++_misses >= 4) _failed = true;
                }
                if (!s.waiting && !s.onWire) return i;
                // Not even taken off our hands: the matrix has stopped listening.
                if (s.onWire && millis() - s.sentMs > 3 * ACK_TIMEOUT_MS) _failed = true;
            }
            pump(2);
        }
    }
    bool settle() { // everything sent has been answered
        for (Slot& s : _slot) while (s.waiting || s.onWire) if (freeSlotOrBroken()) return false;
        return !broken();
    }
    bool freeSlotOrBroken() {
        if (broken()) return true;
        for (Slot& s : _slot)
            if (millis() - s.sentMs > ACK_TIMEOUT_MS && s.waiting && !s.onWire) { s.waiting = false; _lastOk = false; _lost++; }
            else if (s.onWire && millis() - s.sentMs > 3 * ACK_TIMEOUT_MS) _failed = true;
        pump(2);
        return broken();
    }

    // The encoder's sink.
    struct Sink {
        Driver& d;
        uint8_t* buffer() {
            d._building = d.freeSlot();
            return d._building < 0 ? nullptr : d._slot[d._building].t->data_buffer;
        }
        bool send(size_t payload) { return d.submit(d._building, payload); }
    };
    bool submit(int i, size_t payload) {
        Slot& s = _slot[i];
        s.seq = _seq = (uint16_t)(_seq % 65000 + 1);
        s.t->num_bytes = (int)seal(s.t->data_buffer, payload, s.seq);
        s.sentMs = millis();
        s.onWire = s.waiting = true;
        if (usb_host_transfer_submit(s.t) == ESP_OK) return true;
        s.onWire = s.waiting = false;
        _failed = true;
        return false;
    }
    // One command on its own; true if the matrix took it.
    bool command(const uint8_t* payload, size_t n) {
        const int i = freeSlot();
        if (i < 0) return false;
        memcpy(_slot[i].t->data_buffer + HEADER, payload, n);
        _lastOk = false;
        return submit(i, n) && settle() && _lastOk;
    }

    // ---- The device ----------------------------------------------------------------------
    // Its CDC serial data interface: the one with a bulk endpoint each way.
    bool findEndpoints() {
        const usb_config_desc_t* cfg;
        if (usb_host_get_active_config_descriptor(_dev, &cfg) != ESP_OK) return false;
        const uint8_t* p = (const uint8_t*)cfg;
        uint8_t intf = 0;
        _epIn = _epOut = 0;
        for (int at = 0; at + 2 <= cfg->wTotalLength && p[at] >= 2; at += p[at]) {
            if (p[at + 1] == 0x04) intf = p[at + 2];                                  // interface
            else if (p[at + 1] == 0x05 && (p[at + 3] & 3) == 2) {                     // bulk endpoint
                (p[at + 2] & 0x80 ? _epIn : _epOut) = p[at + 2];
                _intf = intf;
            }
        }
        return _epIn && _epOut;
    }

    bool open(uint8_t addr) {
        if (usb_host_device_open(_client, addr, &_dev) != ESP_OK) { _dev = nullptr; failed("open", 0); return false; }
        const usb_device_desc_t* d;
        usb_host_get_device_descriptor(_dev, &d);
        Serial.printf("[USB matrix] device %04x:%04x\n", d->idVendor, d->idProduct);
        const bool ours = d->idVendor == 0xEEEE && d->idProduct == 0x3333;
        const bool found = ours && findEndpoints();
        const esp_err_t claimed = found ? usb_host_interface_claim(_client, _dev, _intf, 0) : ESP_FAIL;
        if (claimed != ESP_OK) {
            failed(found ? "claim" : "endpoints", claimed);
            usb_host_device_close(_client, _dev);
            _dev = nullptr;
            say(ours ? "error" : "other");
            return false;
        }
        _gone = _failed = false;
        _misses = 0;
        _mem->replies.reset();
        _mem->encoder.invalidate();
        for (Slot& s : _slot) {
            s.onWire = s.waiting = false;
            s.t->device_handle = _dev; s.t->bEndpointAddress = _epOut; s.t->callback = onOut; s.t->context = this;
        }
        _in->device_handle = _dev; _in->bEndpointAddress = _epIn; _in->callback = onIn; _in->context = this;
        _in->num_bytes = 64;
        // "A terminal is connected" (DTR + RTS), as a computer opening the port says.
        static const uint8_t setup[8] = {0x21, 0x22, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00};
        memcpy(_ctl->data_buffer, setup, sizeof(setup));
        _ctl->num_bytes = sizeof(setup);
        _ctl->device_handle = _dev; _ctl->bEndpointAddress = 0; _ctl->callback = onCtl; _ctl->context = this;
        _ctlBusy = usb_host_transfer_submit_control(_client, _ctl) == ESP_OK;
        listen();
        for (uint32_t t0 = millis(); _ctlBusy && !_gone && millis() - t0 < 1000;) pump(5);
        return true;
    }

    void close() {
        _streaming = false;
        // Transfers have to come home before the interface can be released.
        if (!_gone) for (uint8_t ep : {_epIn, _epOut}) { usb_host_endpoint_halt(_dev, ep); usb_host_endpoint_flush(_dev, ep); }
        auto busy = [this] { bool b = _inBusy || _ctlBusy; for (Slot& s : _slot) b |= s.onWire; return b; };
        _failed = true; // no re-listening
        for (uint32_t t0 = millis(); busy() && millis() - t0 < 1000;) pump(5);
        if (!_gone) for (uint8_t ep : {_epIn, _epOut}) usb_host_endpoint_clear(_dev, ep);
        usb_host_interface_release(_client, _dev, _intf);
        usb_host_device_close(_client, _dev);
        _dev = nullptr;
        _gone = false;
    }

    // Draw on the matrix until it's unplugged, fails, or nobody wants it any more.
    void stream() {
        for (int tries = 0; !command(DRAW_MODE_ON, sizeof(DRAW_MODE_ON)); tries++) {
            if (broken() || tries == 5) { failed("draw mode", tries); _failed = true; return; }
            delay(200);
        }
        say("connected");
        _fresh = _streaming = true;
        uint32_t lastSend = millis(), fpsMs = lastSend, fpsFrames = _frames;
        uint32_t trouble = _refused + _lost;
        while (_wanted && !broken()) {
            const uint32_t now = millis();
            if (now - fpsMs >= 1000) {
                _fps = (uint8_t)min<uint32_t>(255, (_frames - fpsFrames) * 1000 / (now - fpsMs));
                fpsMs = now; fpsFrames = _frames;
            }
            if (_refused + _lost != trouble) {
                // A packet went missing, or something else (its remote, its phone app) took it out of draw mode.
                if (!command(DRAW_MODE_ON, sizeof(DRAW_MODE_ON))) delay(200);
                trouble = _refused + _lost;
                _mem->encoder.invalidate();
                _fresh = true;
            }
            // A still picture sends nothing, so say hello now and then to notice a refusal.
            if (!_fresh && now - lastSend > 3000) { _mem->encoder.invalidate(); _fresh = true; }
            if (!_fresh.exchange(false)) { pump(5); continue; }
            xSemaphoreTake(_lock, portMAX_DELAY);
            memcpy(_mem->frame, _mem->pending, sizeof(_mem->frame));
            xSemaphoreGive(_lock);
            Sink sink{*this};
            const uint16_t before = _seq;
            if (_mem->encoder.frame(_mem->frame, sink)) _frames = _frames + 1;
            if (_seq != before) lastSend = millis();
            else pump(1);
        }
        if (broken()) failed(_gone ? "unplugged" : "stream", _misses);
        if (!broken()) { command(DRAW_MODE_OFF, sizeof(DRAW_MODE_OFF)); say("stopped"); }
    }

    bool install() {
        usb_host_config_t host = {};
        host.intr_flags = ESP_INTR_FLAG_LEVEL1;
        esp_err_t e = usb_host_install(&host);
        if (e == ESP_OK) {
            usb_host_client_config_t c = {};
            c.max_num_event_msg = 5;
            c.async.client_event_callback = onEvent;
            c.async.callback_arg = this;
            e = usb_host_client_register(&c, &_client);
        }
        for (Slot& s : _slot) if (e == ESP_OK) e = usb_host_transfer_alloc(MAX_PACKET + 16, 0, &s.t);
        if (e == ESP_OK) e = usb_host_transfer_alloc(64, 0, &_in);
        if (e == ESP_OK) e = usb_host_transfer_alloc(64, 0, &_ctl);
        if (e != ESP_OK) failed("host", e);
        return e == ESP_OK;
    }

    // Is a USB device on the wires? As a serial port we are a device ourselves, and the matrix,
    // which can be either side, then plays the computer to us. So let go of the wires, and see
    // if it pulls D+ up. (A computer pulls both down.)
    bool deviceThere() {
        USB_SERIAL_JTAG.conf0.usb_pad_enable = 0;
        for (gpio_num_t pin : {GPIO_NUM_19, GPIO_NUM_20}) {
            gpio_set_direction(pin, GPIO_MODE_INPUT);
            gpio_set_pull_mode(pin, GPIO_PULLDOWN_ONLY);
        }
        int steady = 0, dp = 0, dm = 0;
        for (int i = 0; i < 400 && steady < 30; i++, delay(10)) {
            const bool p = gpio_get_level(GPIO_NUM_20), m = gpio_get_level(GPIO_NUM_19);
            dp += p; dm += m;
            steady = p && !m ? steady + 1 : 0;
        }
        _probe = (uint32_t)min(dp, 255) << 16 | (uint32_t)min(dm, 255) << 8;
        for (gpio_num_t pin : {GPIO_NUM_19, GPIO_NUM_20}) gpio_set_pull_mode(pin, GPIO_FLOATING);
        if (steady < 30) {
            // The pull settings above also switched off the port's own D+ pull-up, without which a
            // computer never notices us.
            USB_SERIAL_JTAG.conf0.dp_pullup = 1;
            USB_SERIAL_JTAG.conf0.usb_pad_enable = 1;
        }
        return steady >= 30;
    }
    // A computer notices a serial port within a second or two.
    bool computerSoon() {
        for (int i = 0; i < 30; i++) if (computerThere()) return true;
        return false;
    }

    // A computer numbers a frame every millisecond, so over 100 ms the count moves by 100.
    // (Not HWCDC::isPlugged(): with a matrix on the wires, its single stray "start of frame"s
    // read as a computer, for good.)
    bool computerThere() {
        const uint32_t t0 = millis(), f0 = USB_SERIAL_JTAG.fram_num.sof_frame_index;
        delay(100);
        const uint32_t moved = (USB_SERIAL_JTAG.fram_num.sof_frame_index - f0) & 0x7FF, ms = millis() - t0;
        _sofs = min<uint32_t>(moved, 255);
        return moved + 10 >= ms && moved <= ms + 10;
    }

    void run() {
        // Take the port when the matrix is on it, or when nothing is. Otherwise a computer is.
        // A matrix that was slow to start may be playing the computer, so look again a few times
        // (a real one sees the serial port blink); after that, only once the wires go quiet.
        uint8_t looks = 0;
        uint32_t lookedMs = 0;
        for (int quiet = 30;;) {
            if (_wanted && quiet >= 30) {
                if (deviceThere() || !computerSoon()) break;
                say("computer");
                lookedMs = millis();
                quiet = 0;
            }
            if (!_wanted) delay(100);
            else if (!computerThere()) quiet++;
            else quiet = 0;
            if (looks < 3 && lookedMs && millis() - lookedMs > (15000u << looks)) { looks++; quiet = 30; }
        }
        say("waiting");
        if (!install()) { say("error"); vTaskSuspend(nullptr); }
        uint32_t dMinusSince = millis(), bothSince = dMinusSince;
        for (;;) {
            pump(20);
            // Wiring faults, for hand-made cables. The matrix pulls D+ high and nothing pulls D-:
            // D- high alone means they're swapped, both high that they touch.
            const uint32_t lines = port() >> 10 & 3, now = millis();
            const bool looking = _wanted && !_newAddr && !_addr;
            if (lines != 2 || !looking) dMinusSince = now;
            if (lines != 3 || !looking) bothSince = now;
            if (now - dMinusSince > 1500) say("swapped");
            else if (now - bothSince > 300) say("shorted");
            if (_newAddr) { _addr = _newAddr; _newAddr = 0; }
            if (!_addr || !_wanted) continue;
            if (!open(_addr)) { _addr = 0; continue; }
            stream();
            const bool gone = _gone;
            close();
            if (gone) { _addr = 0; say("waiting"); }
            else if (_wanted) { say("error"); delay(1000); } // still plugged in: try again
        }
    }
};

} // namespace UsbMatrix
#else
#define USB_MATRIX_ENABLED 0
#endif

// The bus. Same shape as the NeoPixelBus calls LedWrapper makes (see NetOutputBus).
class UsbMatrixBus {
public:
    static const int PIXELS = 32 * 32;
    void Begin() {
#if USB_MATRIX_ENABLED
        if (!UsbMatrix::Driver::get().start()) Serial.println("[USB matrix] out of memory");
#endif
    }
    ~UsbMatrixBus() {
#if USB_MATRIX_ENABLED
        UsbMatrix::Driver::get().stop();
#endif
    }
    bool CanShow() const { return true; }
    void SetLuminance(uint8_t b) { _lum = b; }
    void SetPixelColor(uint16_t i, const RgbColor& c) {
        if (i >= PIXELS) return;
        uint8_t* p = _px + 3 * i;
        p[0] = scale(c.R); p[1] = scale(c.G); p[2] = scale(c.B);
    }
    RgbColor GetPixelColor(uint16_t i) const {
        return i < PIXELS ? RgbColor(_px[3 * i], _px[3 * i + 1], _px[3 * i + 2]) : RgbColor(0);
    }
    size_t PixelsSize() const { return sizeof(_px); }
    void Show(bool = false) {
#if USB_MATRIX_ENABLED
        UsbMatrix::Driver::get().show(_px);
#endif
    }
private:
    uint8_t _px[PIXELS * 3] = {0};
    uint8_t _lum = 255;
    uint8_t scale(uint8_t v) const { return _lum == 255 ? v : (uint8_t)(((uint16_t)v * (_lum + 1)) >> 8); }
};
