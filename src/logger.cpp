#include "logger.h"
#include "paths.h"

#include <iostream>
#include <chrono>
#include <iomanip>
#include <sstream>
#include <filesystem>
#include <thread>

namespace clipvault {

Logger& Logger::instance()
{
    static Logger instance;
    return instance;
}

Logger::~Logger()
{
    shutdown();
}

bool Logger::initialize(const std::string& filename)
{
    std::lock_guard<std::mutex> lock(mutex_);
    filename_ = filename;
    rotate();
    return file_.is_open();
}

// Keeps what earlier sessions logged: that is where a crash left its traces.
void Logger::rotate()
{
    if (file_.is_open()) file_.close();
    const auto backup = [this](int index) {
        return std::filesystem::path(paths::to_wide(index ? filename_ + "." + std::to_string(index) : filename_));
    };
    std::error_code error;
    std::filesystem::remove(backup(kBackups), error);
    for (int i = kBackups - 1; i > 0; --i) std::filesystem::rename(backup(i), backup(i + 1), error);
    // A recorder that just crashed can hold its log for a moment longer.
    for (int attempt = 0; attempt < 40 && std::filesystem::exists(backup(0), error); ++attempt) {
        std::filesystem::rename(backup(0), backup(1), error);
        if (error) std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    file_.open(backup(0), std::ios::out | std::ios::trunc);
    written_ = 0;
}

void Logger::shutdown()
{
    std::lock_guard<std::mutex> lock(mutex_);
    if (file_.is_open()) file_.close();
}

void Logger::log(LogLevel level, const char* file, int line, const std::string& message)
{
    if (level < min_level_) {
        return;
    }

    std::lock_guard<std::mutex> lock(mutex_);

    // Get timestamp
    auto now = std::chrono::system_clock::now();
    auto time = std::chrono::system_clock::to_time_t(now);
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        now.time_since_epoch()) % 1000;

    std::tm tm_buf;
    localtime_s(&tm_buf, &time);

    // Level string
    const char* level_str = "???";
    switch (level) {
        case LogLevel::Debug:   level_str = "DEBUG"; break;
        case LogLevel::Info:    level_str = "INFO"; break;
        case LogLevel::Warning: level_str = "WARN"; break;
        case LogLevel::Error:   level_str = "ERROR"; break;
    }

    // Format message
    std::ostringstream ss;
    ss << std::put_time(&tm_buf, "%Y-%m-%d %H:%M:%S")
       << "." << std::setfill('0') << std::setw(3) << ms.count()
       << " [" << level_str << "] "
       << message;

    std::string formatted = ss.str();

    if (file_.is_open()) {
        if (written_ > kMaxLogSize) rotate();
        file_ << formatted << std::endl;
        written_ += formatted.size() + 2;
    }

    // Write to console
    if (console_output_) {
        std::cout << formatted << std::endl;
    }
}

} // namespace clipvault
