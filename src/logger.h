#pragma once

#include <string>
#include <fstream>
#include <mutex>

namespace clipvault {

enum class LogLevel {
    Debug,
    Info,
    Warning,
    Error
};

class Logger {
public:
    static Logger& instance();

    // Starts a new log and keeps the previous ones as <name>.1, .2 and .3.
    // Logging is never a reason not to record, so failing to open it is harmless.
    bool initialize(const std::string& filename);
    void shutdown();

    void log(LogLevel level, const char* file, int line, const std::string& message);

    void set_level(LogLevel level) { min_level_ = level; }
    void set_console_output(bool enabled) { console_output_ = enabled; }

private:
    Logger() = default;
    ~Logger();

    Logger(const Logger&) = delete;
    Logger& operator=(const Logger&) = delete;

    void rotate();

    std::ofstream file_;
    std::mutex mutex_;
    std::string filename_;
    LogLevel min_level_ = LogLevel::Info;
    bool console_output_ = false;
    size_t written_ = 0;

    static constexpr size_t kMaxLogSize = 5 * 1024 * 1024;
    static constexpr int kBackups = 3;
};

} // namespace clipvault

// Convenience macros
#define LOG_DEBUG(msg) clipvault::Logger::instance().log(clipvault::LogLevel::Debug, __FILE__, __LINE__, msg)
#define LOG_INFO(msg) clipvault::Logger::instance().log(clipvault::LogLevel::Info, __FILE__, __LINE__, msg)
#define LOG_WARNING(msg) clipvault::Logger::instance().log(clipvault::LogLevel::Warning, __FILE__, __LINE__, msg)
#define LOG_ERROR(msg) clipvault::Logger::instance().log(clipvault::LogLevel::Error, __FILE__, __LINE__, msg)
