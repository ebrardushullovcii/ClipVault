// Exercises src/window_capture_async.h on real worker threads for
// scripts/window-capture-async.test.mjs.
#include "../src/window_capture_async.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <iostream>
#include <mutex>
#include <thread>

using namespace clipvault;

namespace {

struct FakeSession {
    int id = 0;
};

#define CHECK(cond)                                                                      \
    do {                                                                                 \
        if (!(cond)) {                                                                   \
            std::cerr << "FAIL (" << __LINE__ << "): " << #cond << "\n";                 \
            return 1;                                                                    \
        }                                                                                \
    } while (0)

int test_stalled_start_timeout_and_cap()
{
    std::atomic<int> in_flight{0};
    std::atomic<int> cleaned_id{0};
    std::atomic<int> cleanup_calls{0};
    auto cleanup = [&](FakeSession& s) {
        if (s.id != 0) {
            cleaned_id.store(s.id, std::memory_order_release);
            cleanup_calls.fetch_add(1, std::memory_order_acq_rel);
            s.id = 0;
        }
    };

    std::mutex gate_mu;
    std::condition_variable gate_cv;
    bool release_worker = false;
    bool worker_entered = false;

    AsyncSessionStarter<FakeSession> starter;
    AsyncSessionStarter<FakeSession>::StatePtr state;
    CHECK(starter.try_begin(in_flight, 1, state));
    CHECK(in_flight.load() == 1);

    // Second starter cannot launch while cap (1) is reached.
    AsyncSessionStarter<FakeSession> other_starter;
    AsyncSessionStarter<FakeSession>::StatePtr other_state;
    CHECK(!other_starter.try_begin(in_flight, 1, other_state));

    std::thread worker([&]() {
        {
            std::lock_guard<std::mutex> lock(gate_mu);
            worker_entered = true;
            gate_cv.notify_all();
        }
        std::unique_lock<std::mutex> lock(gate_mu);
        gate_cv.wait(lock, [&] { return release_worker; });
        AsyncSessionStarter<FakeSession>::complete(
            state, 0, FakeSession{42}, cleanup, in_flight);
    });

    {
        std::unique_lock<std::mutex> lock(gate_mu);
        gate_cv.wait(lock, [&] { return worker_entered; });
    }

    // Simulate render ticks while worker is stalled: must never block, and must time out cleanly.
    const auto t0 = std::chrono::steady_clock::now();
    long hr = -1;
    FakeSession ready{};
    using Status = AsyncSessionStarter<FakeSession>::PollStatus;
    for (int i = 0; i < 34; ++i) {
        CHECK(starter.poll(0.1f, 3.5f, hr, ready, cleanup) == Status::Pending);
    }
    CHECK(starter.poll(0.2f, 3.5f, hr, ready, cleanup) == Status::TimedOut);
    const auto elapsed_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0)
            .count();
    CHECK(elapsed_ms < 200);
    CHECK(ready.id == 0);

    // While stalled worker is still stuck inside OS call, cap still prevents thread leak.
    AsyncSessionStarter<FakeSession>::StatePtr retry_state;
    CHECK(!starter.try_begin(in_flight, 1, retry_state));

    // Unblock stalled worker: it must clean up its abandoned session on the worker thread.
    {
        std::lock_guard<std::mutex> lock(gate_mu);
        release_worker = true;
        gate_cv.notify_all();
    }
    worker.join();

    CHECK(in_flight.load() == 0);
    CHECK(cleanup_calls.load() == 1);
    CHECK(cleaned_id.load() == 42);

    // Next attempt succeeds once the slot is free.
    CHECK(starter.try_begin(in_flight, 1, retry_state));
    AsyncSessionStarter<FakeSession>::complete(
        retry_state, 0, FakeSession{99}, cleanup, in_flight);
    CHECK(starter.poll(0.016f, 3.5f, hr, ready, cleanup) == Status::Ready);
    CHECK(ready.id == 99);
    CHECK(in_flight.load() == 0);
    return 0;
}

int test_cancel_on_destroy_and_device_loss()
{
    std::atomic<int> in_flight{0};
    std::atomic<int> cleaned_total{0};
    auto cleanup = [&](FakeSession& s) {
        if (s.id != 0) {
            cleaned_total.fetch_add(s.id, std::memory_order_acq_rel);
            s.id = 0;
        }
    };

    // Case A: cancel while worker is still running (device_lost / destroy).
    std::mutex gate_mu;
    std::condition_variable gate_cv;
    bool release_worker = false;

    AsyncSessionStarter<FakeSession> starter;
    AsyncSessionStarter<FakeSession>::StatePtr state;
    CHECK(starter.try_begin(in_flight, 1, state));
    const uint64_t gen_before = starter.generation();

    std::thread worker([&]() {
        std::unique_lock<std::mutex> lock(gate_mu);
        gate_cv.wait(lock, [&] { return release_worker; });
        AsyncSessionStarter<FakeSession>::complete(
            state, 0, FakeSession{7}, cleanup, in_flight);
    });

    starter.cancel(cleanup);
    CHECK(!starter.is_pending());
    CHECK(starter.generation() > gen_before);

    {
        std::lock_guard<std::mutex> lock(gate_mu);
        release_worker = true;
        gate_cv.notify_all();
    }
    worker.join();
    CHECK(cleaned_total.load() == 7);
    CHECK(in_flight.load() == 0);

    // Case B: cancel AFTER worker finished, BEFORE poll().
    AsyncSessionStarter<FakeSession>::StatePtr state2;
    CHECK(starter.try_begin(in_flight, 1, state2));
    AsyncSessionStarter<FakeSession>::complete(
        state2, 0, FakeSession{13}, cleanup, in_flight);
    starter.cancel(cleanup);
    CHECK(cleaned_total.load() == 20);
    CHECK(in_flight.load() == 0);

    // Case C: failed HRESULT cleans up and reports Failed.
    AsyncSessionStarter<FakeSession>::StatePtr state3;
    CHECK(starter.try_begin(in_flight, 1, state3));
    AsyncSessionStarter<FakeSession>::complete(
        state3, -1, FakeSession{5}, cleanup, in_flight);
    long hr = 0;
    FakeSession ready{};
    using Status = AsyncSessionStarter<FakeSession>::PollStatus;
    CHECK(starter.poll(0.016f, 3.5f, hr, ready, cleanup) == Status::Failed);
    CHECK(hr == -1);
    CHECK(ready.id == 0);
    CHECK(cleaned_total.load() == 25);
    CHECK(in_flight.load() == 0);

    return 0;
}

} // namespace

int main()
{
    if (test_stalled_start_timeout_and_cap() != 0) return 1;
    if (test_cancel_on_destroy_and_device_loss() != 0) return 1;
    std::cout << "OK\n";
    return 0;
}
