import XCTest
@testable import Infinitary
@testable import InfinitaryKit

/// INF-10492's pick C, the large fleet's galaxy: past 48 crew each formation's orbits become two spiral arms, on the
/// iPhone and iPad as on the desktop. The desktop's own readings, recorded by scripts/generate-phone-scene.ts, are read
/// back through the phone's twin.
@MainActor final class PhoneLargeFleetTests: XCTestCase {
    private struct Readings: Decodable {
        struct Arm: Decodable { let length: Double; let turnAt: [[Double]] }
        let arm: Arm
        let dust: [[Double]]
        /// Each crew count's drawn glyph on the first and second arm, before the depth cue.
        let home: [String: [Double]]
        let cluster: [String: [Double]]
        /// count, landing (1 or 0), ms, blend, shimmer.
        let switching: [[Double]]
    }
    private func readings() throws -> Readings {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "PhoneLargeFleet.generated", withExtension: "json"))
        return try JSONDecoder().decode(Readings.self, from: Data(contentsOf: url))
    }

    /// `count` working crew on one computer, home or `device`.
    private func roster(_ count: Int, device: String?) throws -> PhoneSceneRoster {
        let tasks: [[String: Any]] = (0..<count).map { i in
            var task: [String: Any] = ["id": "crew-\(i)", "key": "crew-\(i)", "projectId": "p", "kind": "work", "title": "crew-\(i)",
                                       "status": "active", "createdAt": Double(i), "blockedBy": [String](), "activity": "running"]
            if let device { task["executionDeviceId"] = device }
            return task
        }
        let json: [String: Any] = ["seq": 1, "tasks": tasks, "projects": [["id": "p", "name": "Infinitary"]], "links": [[String: Any]]()]
        let board = try JSONDecoder().decode(PhoneBoard.self, from: JSONSerialization.data(withJSONObject: json))
        let presence = try JSONDecoder().decode([PhoneComputerPresence].self, from: Data(#"[{"id":"studio","name":"Studio","inReach":true}]"#.utf8))
        return PhoneSceneRoster(board: board, presence: presence, homeName: "Mac", inReach: true, generation: 1)
    }

    func testArmsAndDustAreTheDesktops() throws {
        let r = try readings()
        XCTAssertEqual(PhoneLargeFleet.length, r.arm.length, accuracy: 1e-5)
        for reading in r.arm.turnAt { XCTAssertEqual(PhoneLargeFleet.turnAt(reading[0]), reading[1], accuracy: 1e-5, "along \(reading[0])") }
        for (i, desk) in r.dust.enumerated() {
            let m = PhoneLargeFleet.motes[i]
            let phone = [Double(m.arm), m.u, m.turn, m.offsetPx, m.sizePx, m.alpha, m.twinkle, m.tint]
            for (a, b) in zip(phone, desk) { XCTAssertEqual(a, b, accuracy: 1e-5, "mote \(i)") }
        }
    }

    /// The glide in waits for the crewmate over 48 to land and lights softly; the way back is quicker, with no light.
    func testSwitchGlidesAsTheDesktops() throws {
        var fleet = PhoneLargeFleet.Switch()
        fleet.step(count: 48, landing: false, now: 0, settled: true)
        for reading in try readings().switching {
            fleet.step(count: Int(reading[0]), landing: reading[1] == 1, now: reading[2] / 1000, settled: false)
            XCTAssertEqual(fleet.blend, reading[3], accuracy: 1e-6, "blend at \(reading[2]) ms")
            XCTAssertEqual(fleet.shimmer, reading[4], accuracy: 1e-6, "shimmer at \(reading[2]) ms")
        }
    }

    /// Crew keep their glyph until the arms fill, then shrink to no less than 44% of it, at home and in a cluster.
    func testGlyphsShrinkAsTheDesktops() throws {
        let r = try readings()
        for (device, table) in [(nil, r.home), ("studio", r.cluster)] as [(String?, [String: [Double]])] {
            for (count, sizes) in table {
                let roster = try roster(Int(count)!, device: device)
                let computer = try XCTUnwrap(roster.computers.first { $0.id == (device ?? "home") })
                let frame = PhoneSceneMotion().frame(roster: roster, now: 0, settled: true)
                for (plane, px) in sizes.enumerated() {
                    let glyphs = frame.glyphs.filter { computer.book.crew[$0.task.id]?.plane == plane }
                    XCTAssertFalse(glyphs.isEmpty, "\(count) crew on \(device ?? "home")'s orbit \(plane)")
                    for glyph in glyphs { XCTAssertEqual(glyph.px, px, accuracy: 1e-6, "\(count) crew on \(device ?? "home")") }
                }
            }
        }
    }

    /// The dust shows only past 48, and the formation's area reaches the galaxy's rim.
    func testDustAndAreaFollowTheCount() throws {
        let at48 = try roster(48, device: nil), at49 = try roster(49, device: nil)
        XCTAssertTrue(PhoneSceneMotion().frame(roster: at48, now: 0, settled: true).dust.isEmpty)
        XCTAssertFalse(PhoneSceneMotion().frame(roster: at49, now: 0, settled: true).dust.isEmpty)
        let home = try XCTUnwrap(at49.computers.first { $0.id == "home" })
        XCTAssertEqual(home.radius, PhoneLargeFleet.tuning.outerRadiusPx * PhoneSceneRoster.ringScale, accuracy: 1e-9)
    }
}
