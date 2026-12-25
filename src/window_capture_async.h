#pragma once

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <utility>

namespace clipvault {

// Coordinates asynchronous session startup for window capture so potentially
// blocking WinRT/DWM calls never execute on the libobs graphics thread or hold
// the graphics mutex. Designed to never join a stalled worker thread on cancel,
// device loss, or source destruction.
template <typename Session>
class AsyncSessionStarter {
public:
    enum class PollStatus {
        Idle,
        Pending,
        Ready,
        Failed,
        TimedOut,
    };

    struct State {
        std::mutex mutex;
        bool done = false;
        bool abandoned = false;
        uint64_t generation = 0;
        long result = 0;
        Session session{};
    };

    using StatePtr = std::shared_ptr<State>;

    bool is_pending() const { return static_cast<bool>(pending_); }
    uint64_t generation() const { return generation_; }

    // Attempts to reserve an async start slot under the process-wide concurrency
    // cap so a hung OS call cannot accumulate unbounded worker threads.
    bool try_begin(std::atomic<int>& in_flight, int max_in_flight, StatePtr& out_state)
    {
        if (pending_) return false;
        int current = in_flight.load(std::memory_order_relaxed);
        while (true) {
            if (current >= max_in_flight) return false;
            if (in_flight.compare_exchange_weak(
                    current, current + 1, std::memory_order_acq_rel, std::memory_order_relaxed)) {
                break;
            }
        }

        ++generation_;
        elapsed_ = 0.0f;
        pending_ = std::make_shared<State>();
        pending_->generation = generation_;
        out_state = pending_;
        return true;
    }

    // Called by the worker thread once session creation finishes (or fails).
    // If the starter already cancelled or timed out, cleans up on the worker.
    template <typename CleanupFn>
    static void complete(
        const StatePtr& state,
        long result,
        Session session,
        CleanupFn&& cleanup,
        std::atomic<int>& in_flight)
    {
        bool cleanup_here = false;
        {
            std::lock_guard<std::mutex> lock(state->mutex);
            if (state->abandoned) {
                cleanup_here = true;
            } else {
                state->result = result;
                state->session = std::move(session);
                state->done = true;
            }
        }
        if (cleanup_here) cleanup(session);
        in_flight.fetch_sub(1, std::memory_order_acq_rel);
    }

    // Polls the pending attempt without blocking. Never holds `state->mutex`
    // while invoking `cleanup`.
    template <typename CleanupFn>
    PollStatus poll(
        float dt_seconds,
        float timeout_seconds,
        long& out_result,
        Session& out_session,
        CleanupFn&& cleanup)
    {
        if (!pending_) return PollStatus::Idle;

        StatePtr finished;
        bool valid = false;
        long result = 0;
        Session session{};
        {
            std::lock_guard<std::mutex> lock(pending_->mutex);
            if (pending_->done) {
                finished = std::move(pending_);
                valid = !finished->abandoned && finished->generation == generation_;
                result = finished->result;
                session = std::move(finished->session);
                elapsed_ = 0.0f;
            } else {
                elapsed_ += dt_seconds;
                if (elapsed_ >= timeout_seconds) {
                    pending_->abandoned = true;
                    pending_.reset();
                    elapsed_ = 0.0f;
                    return PollStatus::TimedOut;
                }
                return PollStatus::Pending;
            }
        }

        if (!valid) {
            cleanup(session);
            return PollStatus::Failed;
        }
        out_result = result;
        if (result >= 0) {
            out_session = std::move(session);
            return PollStatus::Ready;
        }
        cleanup(session);
        return PollStatus::Failed;
    }

    // Cancels any pending attempt and invalidates stale completions without
    // joining the worker thread.
    template <typename CleanupFn>
    void cancel(CleanupFn&& cleanup)
    {
        ++generation_;
        elapsed_ = 0.0f;
        if (!pending_) return;

        StatePtr state = std::move(pending_);
        bool cleanup_completed = false;
        Session session{};
        {
            std::lock_guard<std::mutex> lock(state->mutex);
            state->abandoned = true;
            if (state->done) {
                session = std::move(state->session);
                cleanup_completed = true;
            }
        }
        if (cleanup_completed) cleanup(session);
    }

private:
    uint64_t generation_ = 0;
    float elapsed_ = 0.0f;
    StatePtr pending_;
};

} // namespace clipvault
