#pragma once

#include "led_manager.h" // For LedStripConfig, LedChipset, ColorOrderValue, and LedManager
#include <LittleFS.h>
#include "mpack.h"      // Amalgamated MPack header (added to src/)
#include <vector>
#include <Arduino.h>    // For String (debug), and basic types

namespace LedConfig {

// --- Constants for Configuration ---
const char* const DEFAULT_CONFIG_FILENAME = "/led_config.mpack";
const uint8_t CONFIG_FILE_VERSION = 1;

// MessagePack Keys
namespace ConfigKeys {
    const char* const VERSION = "v";
    const char* const GLOBAL_BRIGHTNESS = "gb";
    const char* const STRIPS = "strips";
    // Strip Keys
    const char* const CHIPSET = "cs";
    const char* const PIN = "pin";
    const char* const CLOCK_PIN = "clk"; // 4-wire SPI (APA102/SK9822) clock pin, optional
    const char* const SPI_KHZ = "khz";   // 4-wire hardware-SPI clock in kHz (u16), optional; 0/absent = chipset default
    const char* const NUM_LEDS = "num";
    const char* const COLOR_ORDER = "co";
    const char* const RMT_CHANNEL = "rmt";
    const char* const WIDTH = "w";
    const char* const HEIGHT = "h";
    const char* const ORIENTATION = "ort";
    const char* const GAMMA = "gm"; // per-strip gamma*100 (u16), optional
    const char* const WHITE_POINT = "wp"; // per-strip white point packed 0xRRGGBB (u32), optional
    const char* const DITHER = "de"; // per-strip temporal-dither opt-in (bool), optional
    const char* const AUTO_WHITE = "aw"; // RGBW auto-white mode (u8, AutoWhiteMode), optional
    const char* const W_LED_COLOR = "wc"; // white-die color packed 0xRRGGBB (u32), optional
    // Network strips only (chipset NET_*):
    const char* const NET_HOST = "host";  // target: mDNS name, DNS name or IP literal (string)
    const char* const NET_PORT = "port";  // u16, 0 = protocol default
    const char* const NET_OFFSET = "noff"; // u32: DDP first pixel / Art-Net & sACN first universe
} // namespace ConfigKeys

// Structure to hold the complete configuration for serialization/deserialization
struct FullLedConfiguration {
    uint8_t globalBrightness = 255; // Default global brightness
    std::vector<LedStripConfig> strips;
    uint8_t fileVersion = 0; // Version of the loaded file, 0 if not loaded or default

    bool isDefault() const {
        return globalBrightness == 255 && strips.empty() && fileVersion == 0;
    }
};


class ConfigManager {
public:
    ConfigManager(LedManager& ledManager) : _ledManager(ledManager) {
    }

    bool saveConfiguration(const char* filePath = DEFAULT_CONFIG_FILENAME) const {
        mpack_writer_t writer;
        char* mpack_buffer = nullptr;
        size_t mpack_size = 0;
        mpack_writer_init_growable(&writer, &mpack_buffer, &mpack_size);

        // Root map: version, global_brightness, strips (3 key-value pairs)
        mpack_start_map(&writer, 3);

        // Version
        mpack_write_cstr(&writer, ConfigKeys::VERSION);
        mpack_write_u8(&writer, CONFIG_FILE_VERSION);

        // Global Brightness
        mpack_write_cstr(&writer, ConfigKeys::GLOBAL_BRIGHTNESS);
        mpack_write_u8(&writer, _ledManager.getSaveBrightness());

        // Strips Array
        mpack_write_cstr(&writer, ConfigKeys::STRIPS);
        size_t numStrips = _ledManager.getNumStrips();
        // Play together's runtime strips are never saved; they exist while the group does.
        size_t saved = 0;
        for (size_t i = 0; i < numStrips; ++i) {
            const LedBus* bus = _ledManager.getStrip(i);
            if (bus && !bus->getConfig().netRuntime) saved++;
        }
        mpack_start_array(&writer, saved);

        for (size_t i = 0; i < numStrips; ++i) {
            const LedBus* bus = _ledManager.getStrip(i);
            if (bus && !bus->getConfig().netRuntime) {
                const LedStripConfig& stripConfig = bus->getConfig();
                const bool net = stripConfig.isNetwork();
                // Each strip is a map (15 key-value pairs incl. clock pin, SPI clock, gamma,
                // white point, dither, auto-white mode + white-die color; 3 more on a network
                // strip: its target host, port and offset)
                mpack_start_map(&writer, net ? 18 : 15);
                if (net) {
                    mpack_write_cstr(&writer, ConfigKeys::NET_HOST);   mpack_write_cstr(&writer, stripConfig.host);
                    mpack_write_cstr(&writer, ConfigKeys::NET_PORT);   mpack_write_u16(&writer, stripConfig.netPort);
                    mpack_write_cstr(&writer, ConfigKeys::NET_OFFSET); mpack_write_u32(&writer, stripConfig.netOffset);
                }
                mpack_write_cstr(&writer, ConfigKeys::CHIPSET);
                mpack_write_u8(&writer, static_cast<uint8_t>(stripConfig.chipset));
                mpack_write_cstr(&writer, ConfigKeys::PIN);
                mpack_write_u8(&writer, stripConfig.pin);
                // clk MUST be persisted — 4-wire SPI chipsets (APA102/SK9822) need it. It was
                // missing here while load() read it, so the clock pin reset to 0 every reboot.
                mpack_write_cstr(&writer, ConfigKeys::CLOCK_PIN);
                mpack_write_u8(&writer, stripConfig.clockPin);
                mpack_write_cstr(&writer, ConfigKeys::SPI_KHZ);
                mpack_write_u16(&writer, stripConfig.spiKhz);
                mpack_write_cstr(&writer, ConfigKeys::NUM_LEDS);
                mpack_write_u16(&writer, stripConfig.numLeds);
                mpack_write_cstr(&writer, ConfigKeys::COLOR_ORDER);
                mpack_write_u8(&writer, static_cast<uint8_t>(stripConfig.colorOrder));
                mpack_write_cstr(&writer, ConfigKeys::RMT_CHANNEL);
                mpack_write_u8(&writer, stripConfig.rmtChannel);
                mpack_write_cstr(&writer, ConfigKeys::WIDTH);
                mpack_write_u16(&writer, stripConfig.width);
                mpack_write_cstr(&writer, ConfigKeys::HEIGHT);
                mpack_write_u16(&writer, stripConfig.height);
                mpack_write_cstr(&writer, ConfigKeys::ORIENTATION);
                mpack_write_u8(&writer, stripConfig.orientation);
                mpack_write_cstr(&writer, ConfigKeys::GAMMA);
                mpack_write_u16(&writer, (uint16_t)(stripConfig.gamma * 100.0f + 0.5f));
                mpack_write_cstr(&writer, ConfigKeys::WHITE_POINT);
                mpack_write_u32(&writer, ((uint32_t)stripConfig.wpR << 16) | ((uint32_t)stripConfig.wpG << 8) | (uint32_t)stripConfig.wpB);
                mpack_write_cstr(&writer, ConfigKeys::DITHER);
                mpack_write_bool(&writer, stripConfig.ditherEnable);
                mpack_write_cstr(&writer, ConfigKeys::AUTO_WHITE);
                mpack_write_u8(&writer, stripConfig.autoWhiteMode);
                mpack_write_cstr(&writer, ConfigKeys::W_LED_COLOR);
                mpack_write_u32(&writer, ((uint32_t)stripConfig.wLedR << 16) | ((uint32_t)stripConfig.wLedG << 8) | (uint32_t)stripConfig.wLedB);
                mpack_finish_map(&writer);
            }
        }
        mpack_finish_array(&writer);
        mpack_finish_map(&writer);

        if (mpack_writer_destroy(&writer) != mpack_ok) {
            Serial.print(F("[ConfigManager] Mpack encoding error: "));
            Serial.println(mpack_error_to_string(mpack_writer_error(&writer)));
            if (mpack_buffer) free(mpack_buffer);
            return false;
        }

        File configFile = LittleFS.open(filePath, FILE_WRITE);
        if (!configFile) {
            Serial.print(F("[ConfigManager] Failed to open config file for writing: "));
            Serial.println(filePath);
            if (mpack_buffer) free(mpack_buffer);
            return false;
        }

        size_t bytesWritten = configFile.write(reinterpret_cast<const uint8_t*>(mpack_buffer), mpack_size);
        configFile.close();
        if (mpack_buffer) free(mpack_buffer);

        if (bytesWritten != mpack_size) {
            Serial.println(F("[ConfigManager] Failed to write complete Mpack data to file."));
            LittleFS.remove(filePath); // Remove potentially corrupted file
            return false;
        }

        Serial.print(F("[ConfigManager] Configuration saved to "));
        Serial.println(filePath);
        return true;
    }

    FullLedConfiguration loadConfigurationFromFile(const char* filePath = DEFAULT_CONFIG_FILENAME, bool* successFlag = nullptr) const {
        FullLedConfiguration loadedConfig; 
        if (successFlag) *successFlag = false;

        if (!LittleFS.exists(filePath)) {
            Serial.print(F("[ConfigManager] Config file not found: "));
            Serial.println(filePath);
            return loadedConfig;
        }

        File configFile = LittleFS.open(filePath, FILE_READ);
        if (!configFile) {
            Serial.print(F("[ConfigManager] Failed to open config file for reading: "));
            Serial.println(filePath);
            return loadedConfig;
        }

        size_t fileSize = configFile.size();
        if (fileSize == 0) {
            Serial.println(F("[ConfigManager] Config file is empty."));
            configFile.close();
            return loadedConfig;
        }
        if (fileSize > 4096) { // Sanity check for buffer size
            Serial.println(F("[ConfigManager] Config file too large."));
            configFile.close();
            return loadedConfig;
        }

        char* fileBuffer = new (std::nothrow) char[fileSize];
        if (!fileBuffer) {
            Serial.println(F("[ConfigManager] Failed to allocate buffer for config file."));
            configFile.close();
            return loadedConfig;
        }

        size_t bytesRead = configFile.readBytes(fileBuffer, fileSize);
        configFile.close();

        if (bytesRead != fileSize) {
            Serial.println(F("[ConfigManager] Failed to read complete config file."));
            delete[] fileBuffer;
            return loadedConfig;
        }

        mpack_reader_t reader;
        mpack_reader_init_data(&reader, fileBuffer, fileSize);

        uint32_t root_map_count = mpack_expect_map(&reader);
        if (mpack_reader_error(&reader) != mpack_ok) {
            Serial.println(F("[ConfigManager] Error reading root map."));
            mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;
        }


        for (uint32_t i = 0; i < root_map_count; ++i) {
            char key_buffer[32]; // Max key length + null terminator
            // Use mpack_expect_cstr instead of mpack_expect_str_buf to ensure proper null termination
            mpack_expect_cstr(&reader, key_buffer, sizeof(key_buffer));
            if (mpack_reader_error(&reader) != mpack_ok) {
                 Serial.println(F("[ConfigManager] Error reading map key string."));
                 mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;
            }

            if (strcmp(key_buffer, ConfigKeys::VERSION) == 0) {
                loadedConfig.fileVersion = mpack_expect_u8(&reader);
                if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}
                if (loadedConfig.fileVersion > CONFIG_FILE_VERSION) {
                     Serial.print(F("[ConfigManager] Config file version ("));
                     Serial.print(loadedConfig.fileVersion);
                     Serial.print(F(") is newer than supported ("));
                     Serial.print(CONFIG_FILE_VERSION);
                     Serial.println(F("). Loading aborted."));
                     mpack_reader_destroy(&reader); delete[] fileBuffer; return FullLedConfiguration();
                }
            } else if (strcmp(key_buffer, ConfigKeys::GLOBAL_BRIGHTNESS) == 0) {
                loadedConfig.globalBrightness = mpack_expect_u8(&reader);
                if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}
            } else if (strcmp(key_buffer, ConfigKeys::STRIPS) == 0) {
                uint32_t num_strips = mpack_expect_array(&reader);
                if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}
                loadedConfig.strips.reserve(num_strips);
                for (uint32_t s_idx = 0; s_idx < num_strips; ++s_idx) {
                    LedStripConfig stripConfig;
                    bool stripValid = true;
                    uint32_t strip_map_count = mpack_expect_map(&reader);
                    if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}

                    for (uint32_t k_idx = 0; k_idx < strip_map_count; ++k_idx) {
                        // Fix: Use mpack_expect_cstr for proper null termination
                        mpack_expect_cstr(&reader, key_buffer, sizeof(key_buffer));
                        if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}

                        if (strcmp(key_buffer, ConfigKeys::CHIPSET) == 0) {
                            stripConfig.chipset = static_cast<LedChipset>(mpack_expect_u8(&reader));
                        } else if (strcmp(key_buffer, ConfigKeys::PIN) == 0) {
                            stripConfig.pin = mpack_expect_u8(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::CLOCK_PIN) == 0) {
                            stripConfig.clockPin = mpack_expect_u8(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::SPI_KHZ) == 0) {
                            stripConfig.spiKhz = mpack_expect_u16(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::NUM_LEDS) == 0) {
                            stripConfig.numLeds = mpack_expect_u16(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::COLOR_ORDER) == 0) {
                            stripConfig.colorOrder = static_cast<ColorOrderValue>(mpack_expect_u8(&reader));
                        } else if (strcmp(key_buffer, ConfigKeys::RMT_CHANNEL) == 0) {
                            stripConfig.rmtChannel = mpack_expect_u8(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::WIDTH) == 0) {
                            stripConfig.width = mpack_expect_u16(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::HEIGHT) == 0) {
                            stripConfig.height = mpack_expect_u16(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::ORIENTATION) == 0) {
                            stripConfig.orientation = mpack_expect_u8(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::GAMMA) == 0) {
                            // Stored as gamma*100 (integer) to avoid float msgpack quirks.
                            stripConfig.gamma = mpack_expect_u16(&reader) / 100.0f;
                        } else if (strcmp(key_buffer, ConfigKeys::WHITE_POINT) == 0) {
                            uint32_t wp = mpack_expect_u32(&reader);
                            stripConfig.wpR = (wp >> 16) & 0xFF;
                            stripConfig.wpG = (wp >> 8) & 0xFF;
                            stripConfig.wpB = wp & 0xFF;
                        } else if (strcmp(key_buffer, ConfigKeys::DITHER) == 0) {
                            stripConfig.ditherEnable = mpack_expect_bool(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::AUTO_WHITE) == 0) {
                            stripConfig.autoWhiteMode = mpack_expect_u8(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::W_LED_COLOR) == 0) {
                            uint32_t wc = mpack_expect_u32(&reader);
                            stripConfig.wLedR = (wc >> 16) & 0xFF;
                            stripConfig.wLedG = (wc >> 8) & 0xFF;
                            stripConfig.wLedB = wc & 0xFF;
                        } else if (strcmp(key_buffer, ConfigKeys::NET_HOST) == 0) {
                            mpack_expect_cstr(&reader, stripConfig.host, sizeof(stripConfig.host));
                        } else if (strcmp(key_buffer, ConfigKeys::NET_PORT) == 0) {
                            stripConfig.netPort = mpack_expect_u16(&reader);
                        } else if (strcmp(key_buffer, ConfigKeys::NET_OFFSET) == 0) {
                            stripConfig.netOffset = mpack_expect_u32(&reader);
                        } else {
                            // Unknown/extra key (e.g. a field a different firmware build writes, like
                            // the dither flag): skip its value but KEEP the strip. Invalidating the
                            // whole strip here made flashing across firmware variants silently reset
                            // the LED config to defaults.
                            Serial.print(F("[ConfigManager] Unknown key in strip map (skipping): ")); Serial.println(key_buffer);
                            mpack_discard(&reader);
                        }
                        if (mpack_reader_error(&reader) != mpack_ok && stripValid) { /* error handling for value read */ stripValid = false; }
                    }
                    mpack_done_map(&reader);
                    if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}

                    if (stripValid && stripConfig.numLeds > 0) {
                        loadedConfig.strips.push_back(stripConfig);
                    } else {
                        Serial.print(F("[ConfigManager] Invalid or incomplete strip data at index "));
                        Serial.print(s_idx); Serial.println(F(". Skipping."));
                    }
                }
                mpack_done_array(&reader);
                 if (mpack_reader_error(&reader) != mpack_ok) { /* error handling */ mpack_reader_destroy(&reader); delete[] fileBuffer; return loadedConfig;}
            } else {
                Serial.print(F("[ConfigManager] Unknown key in root map: ")); Serial.println(key_buffer);
                mpack_discard(&reader); 
            }
        }
        mpack_done_map(&reader);

        if (mpack_reader_destroy(&reader) != mpack_ok) {
            Serial.print(F("[ConfigManager] Mpack decoding error at end: "));
            Serial.println(mpack_error_to_string(mpack_reader_error(&reader)));
            delete[] fileBuffer;
            return FullLedConfiguration(); // Return default config
        }
        
        delete[] fileBuffer;
        if (successFlag) *successFlag = true;
        Serial.print(F("[ConfigManager] Configuration successfully loaded from "));
        Serial.println(filePath);
        return loadedConfig;
    }

    bool applyConfiguration(const FullLedConfiguration& config) {
        _ledManager.clearStrips(); 
        _ledManager.setGlobalBrightness(config.globalBrightness);

        // Debug: Print detailed configuration being applied
        Serial.println(F("=== LED CONFIGURATION DEBUG ==="));
        Serial.printf("Global Brightness: %d\n", config.globalBrightness);
        Serial.printf("Number of strips: %d\n", config.strips.size());
        
        bool allStripsAdded = true;
        uint8_t nextRmt = 0;
        for (size_t i = 0; i < config.strips.size(); i++) {
            LedStripConfig stripConfig = config.strips[i];
            // RMT channel is an implementation detail, not a user setting: each strip
            // needs its own hardware lane, so just assign sequentially. This ignores
            // whatever the app sent (which defaulted every strip to 0 and made them
            // collide). Network strips drive no pin and take no lane.
            stripConfig.rmtChannel = stripConfig.isNetwork() ? 0 : nextRmt++;
            Serial.printf("Strip %d:\n", i);
            Serial.printf("  Chipset: %d\n", static_cast<int>(stripConfig.chipset));
            Serial.printf("  Pin: %d\n", stripConfig.pin);
            Serial.printf("  NumLeds: %d\n", stripConfig.numLeds);
            Serial.printf("  ColorOrder: %d\n", static_cast<int>(stripConfig.colorOrder));
            Serial.printf("  RMT Channel (auto): %d\n", stripConfig.rmtChannel);

            if (!_ledManager.addStrip(stripConfig)) {
                Serial.print(F("[ConfigManager] Failed to add strip to LedManager: Pin "));
                Serial.println(stripConfig.pin);
                allStripsAdded = false;
            }
        }

        if (!config.strips.empty() || _ledManager.getNumStrips() > 0) {
            _ledManager.begin();
        }

        // Apply any per-strip arbitrary pixel layouts saved on the device.
        loadStripLayouts();

        // Debug: Print final LED manager state
        Serial.printf("Final LED Manager State:\n");
        Serial.printf("  Total strips: %d\n", _ledManager.getNumStrips());
        for (size_t i = 0; i < _ledManager.getNumStrips(); i++) {
            const LedBus* bus = _ledManager.getStrip(i);
            if (bus) {
                Serial.printf("  Strip %d length: %d\n", i, bus->getLength());
            }
        }
        Serial.println(F("=== END CONFIG DEBUG ==="));
        
        Serial.println(F("[ConfigManager] Configuration applied to LedManager."));
        return allStripsAdded;
    }

    bool loadAndApplyConfiguration(const char* filePath = DEFAULT_CONFIG_FILENAME) {
        bool loadSuccess = false;
        FullLedConfiguration loadedConfig = loadConfigurationFromFile(filePath, &loadSuccess);

        if (loadSuccess) {
            // Validate that the loaded config has at least one strip
            if (loadedConfig.strips.empty()) {
                Serial.println(F("[ConfigManager] Loaded config has no strips defined. Using fallback."));
                return false;
            }
            
            // Validate strip configurations
            bool hasValidStrip = false;
            for (const auto& strip : loadedConfig.strips) {
                if (strip.numLeds > 0 && strip.pin < 40) { // Basic validation
                    hasValidStrip = true;
                    break;
                }
            }
            
            if (!hasValidStrip) {
                Serial.println(F("[ConfigManager] No valid strips in loaded config. Using fallback."));
                return false;
            }
            
            Serial.printf("[ConfigManager] Applying config: %d strips, brightness %d\n", 
                         loadedConfig.strips.size(), loadedConfig.globalBrightness);
            return applyConfiguration(loadedConfig);
        }
        Serial.println(F("[ConfigManager] Failed to load configuration file. Using fallback."));
        return false;
    }
    
    // The configured strips. Play together's runtime strips are left out (they always come
    // after the configured ones, so indices still line up with the manager's strips).
    FullLedConfiguration getCurrentConfigurationFromManager() const {
        FullLedConfiguration currentConfig;
        currentConfig.globalBrightness = _ledManager.getGlobalBrightness();
        currentConfig.fileVersion = CONFIG_FILE_VERSION; 

        for (size_t i = 0; i < _ledManager.getNumStrips(); ++i) {
            const LedBus* bus = _ledManager.getStrip(i);
            if (bus && !bus->getConfig().netRuntime) {
                currentConfig.strips.push_back(bus->getConfig());
            }
        }
        return currentConfig;
    }

    bool ensureValidConfigFile(const LedStripConfig& defaultStrip, const char* filePath = DEFAULT_CONFIG_FILENAME) {
        // Check if file exists and has reasonable size
        if (LittleFS.exists(filePath)) {
            File configFile = LittleFS.open(filePath, FILE_READ);
            if (configFile) {
                size_t fileSize = configFile.size();
                configFile.close();
                
                if (fileSize > 0 && fileSize <= 4096) {
                    // File exists and has reasonable size, assume it's valid for now
                    // The actual validation will happen during loadAndApplyConfiguration()
                    Serial.println(F("[ConfigManager] Config file found."));
                    return true;
                } else if (fileSize == 0) {
                    Serial.println(F("[ConfigManager] Config file exists but is empty, writing defaults."));
                } else {
                    Serial.println(F("[ConfigManager] Config file too large, overwriting with defaults."));
                }
            }
        } else {
            Serial.print(F("[ConfigManager] No config file found. Creating default at: "));
            Serial.println(filePath);
        }

        // Create or overwrite with default config
        return createDefaultConfigContent(defaultStrip, filePath);
    }

    bool createDefaultConfigFileIfMissing(const LedStripConfig& defaultStrip, const char* filePath = DEFAULT_CONFIG_FILENAME) {
        if (LittleFS.exists(filePath)) {
            // Check if file is empty
            File configFile = LittleFS.open(filePath, FILE_READ);
            if (configFile) {
                size_t fileSize = configFile.size();
                configFile.close();
                if (fileSize > 0) {
                    Serial.println(F("[ConfigManager] Config file exists and is not empty."));
                    return true;
                }
                Serial.println(F("[ConfigManager] Config file exists but is empty, writing defaults."));
            }
        } else {
            Serial.print(F("[ConfigManager] No config file found. Creating default at: "));
            Serial.println(filePath);
        }

        return createDefaultConfigContent(defaultStrip, filePath);
    }

    // Arbitrary pixel layout per strip (WLED ledmap), stored as /layout_<i>.bin:
    //   [u16 W][u16 H][u16 count][ count × i16 ledIndex ]   (little-endian; count == W*H;
    //   ledIndex = physical LED for that grid cell, or -1 for a gap). Absent file => grid.
    void loadStripLayouts() {
        for (size_t i = 0; i < _ledManager.getNumStrips(); i++) {
            { const LedBus* st = _ledManager.getStrip(i); if (st && st->getConfig().netRuntime) continue; } // layout given at runtime
            char path[24];
            snprintf(path, sizeof(path), "/layout_%u.bin", (unsigned)i);
            if (!LittleFS.exists(path)) { LedBus* st = _ledManager.getStrip(i); if (st) st->clearLayout(); continue; }
            File f = LittleFS.open(path, FILE_READ);
            if (!f) continue;
            size_t sz = f.size();
            uint8_t hdr[6];
            if (sz < 6 || f.readBytes((char*)hdr, 6) != 6) { f.close(); continue; }
            uint16_t W = (uint16_t)(hdr[0] | (hdr[1] << 8));
            uint16_t H = (uint16_t)(hdr[2] | (hdr[3] << 8));
            uint16_t count = (uint16_t)(hdr[4] | (hdr[5] << 8));
            if (W == 0 || H == 0 || count == 0 || sz < (size_t)(6 + (size_t)count * 2)) { f.close(); continue; }
            std::vector<int16_t> map(count);
            for (uint16_t k = 0; k < count; k++) {
                uint8_t b[2];
                if (f.readBytes((char*)b, 2) != 2) { count = k; break; }
                map[k] = (int16_t)(b[0] | (b[1] << 8));
            }
            f.close();
            LedBus* strip = _ledManager.getStrip(i);
            if (strip && count > 0) {
                strip->setLayout(map.data(), count, W, H);
                Serial.printf("[ConfigManager] Strip %u layout: %ux%u grid (%u cells)\n",
                              (unsigned)i, W, H, (unsigned)count);
            }
        }
    }

private:
    LedManager& _ledManager; // Reference to the main LedManager

    bool createDefaultConfigContent(const LedStripConfig& defaultStrip, const char* filePath) {
        FullLedConfiguration defaultConfigStruct;
        defaultConfigStruct.globalBrightness = 20; // Default brightness
        if (defaultStrip.numLeds > 0) { // Only add if it's a valid strip
            defaultConfigStruct.strips.push_back(defaultStrip);
        }
        defaultConfigStruct.fileVersion = CONFIG_FILE_VERSION;

        mpack_writer_t writer;
        char* mpack_buffer = nullptr;
        size_t mpack_size = 0;
        mpack_writer_init_growable(&writer, &mpack_buffer, &mpack_size);

        mpack_start_map(&writer, 3); // version, globalBrightness, strips
        mpack_write_cstr(&writer, ConfigKeys::VERSION);
        mpack_write_u8(&writer, defaultConfigStruct.fileVersion);
        mpack_write_cstr(&writer, ConfigKeys::GLOBAL_BRIGHTNESS);
        mpack_write_u8(&writer, defaultConfigStruct.globalBrightness);
        mpack_write_cstr(&writer, ConfigKeys::STRIPS);
        mpack_start_array(&writer, defaultConfigStruct.strips.size());
        for (const auto& stripCfg : defaultConfigStruct.strips) {
            mpack_start_map(&writer, 12); // + gamma + white point + dither + clock pin
            mpack_write_cstr(&writer, ConfigKeys::CHIPSET);     mpack_write_u8(&writer, static_cast<uint8_t>(stripCfg.chipset));
            mpack_write_cstr(&writer, ConfigKeys::PIN);         mpack_write_u8(&writer, stripCfg.pin);
            mpack_write_cstr(&writer, ConfigKeys::CLOCK_PIN);   mpack_write_u8(&writer, stripCfg.clockPin);
            mpack_write_cstr(&writer, ConfigKeys::NUM_LEDS);    mpack_write_u16(&writer, stripCfg.numLeds);
            mpack_write_cstr(&writer, ConfigKeys::COLOR_ORDER); mpack_write_u8(&writer, static_cast<uint8_t>(stripCfg.colorOrder));
            mpack_write_cstr(&writer, ConfigKeys::RMT_CHANNEL); mpack_write_u8(&writer, stripCfg.rmtChannel);
            mpack_write_cstr(&writer, ConfigKeys::WIDTH);       mpack_write_u16(&writer, stripCfg.width);
            mpack_write_cstr(&writer, ConfigKeys::HEIGHT);     mpack_write_u16(&writer, stripCfg.height);
            mpack_write_cstr(&writer, ConfigKeys::ORIENTATION); mpack_write_u8(&writer, stripCfg.orientation);
            mpack_write_cstr(&writer, ConfigKeys::GAMMA);       mpack_write_u16(&writer, (uint16_t)(stripCfg.gamma * 100.0f + 0.5f));
            mpack_write_cstr(&writer, ConfigKeys::WHITE_POINT); mpack_write_u32(&writer, ((uint32_t)stripCfg.wpR << 16) | ((uint32_t)stripCfg.wpG << 8) | (uint32_t)stripCfg.wpB);
            mpack_write_cstr(&writer, ConfigKeys::DITHER);      mpack_write_bool(&writer, stripCfg.ditherEnable);
            mpack_finish_map(&writer);
        }
        mpack_finish_array(&writer);
        mpack_finish_map(&writer);

        if (mpack_writer_destroy(&writer) != mpack_ok) {
            Serial.print(F("[ConfigManager] Mpack encoding error for default config: "));
            Serial.println(mpack_error_to_string(mpack_writer_error(&writer)));
            if (mpack_buffer) free(mpack_buffer);
            return false;
        }

        File configFile = LittleFS.open(filePath, FILE_WRITE);
        if (!configFile) {
            Serial.println(F("[ConfigManager] Failed to create default config file for writing."));
            if (mpack_buffer) free(mpack_buffer);
            return false;
        }
        size_t bytesWritten = configFile.write(reinterpret_cast<const uint8_t*>(mpack_buffer), mpack_size);
        configFile.close();
        if (mpack_buffer) free(mpack_buffer);

        if (bytesWritten != mpack_size) {
            Serial.println(F("[ConfigManager] Error writing default config to file."));
            LittleFS.remove(filePath);
            return false;
        }
        Serial.println(F("[ConfigManager] Default config file created successfully."));
        return true;
    }
};

} // namespace LedConfig
