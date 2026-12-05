// SPDX-License-Identifier: MIT
pragma solidity 0.8.39;

interface IPriceFeed {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external
        view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @title WarrantyVault
/// @notice Holds HBAR collateral behind service warranties. Cover is priced in USD (8 decimals) and backed in
/// vault units (`unitsPerHbar` per HBAR) at `minRatioBps` of its value at the current feed price. Collateral
/// backing live cover leaves only by payout against an examiner-signed breach, or becomes free once the cover
/// expires and `expire` is called after a one-day grace (with a fresh price for the first 30 days after expiry,
/// and without one after that, so a dead feed cannot lock collateral for ever).
contract WarrantyVault {
    uint8 internal constant NONE = 0;
    uint8 internal constant LIVE = 1;
    uint8 internal constant PAID = 2;
    uint8 internal constant EXPIRED = 3;
    uint256 internal constant GRACE = 1 days;
    uint256 internal constant DEAD_FEED_RELEASE = 30 days;
    /// @dev Gas kept back from a push so a beneficiary that burns what it is given still ends in the credit path.
    uint256 internal constant SEND_RESERVE = 60_000;
    uint256 internal constant BPS = 10_000;
    /// @dev secp256k1 order / 2: signatures with a larger s are malleable copies and are refused.
    uint256 internal constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    bytes32 internal constant BREACH_TAG = keccak256("brood.breach.v1");

    struct Cover {
        address beneficiary;
        uint64 expiry;
        uint8 status;
        uint64 issuedAt;
        uint256 coverageUsdE8;
    }

    address public immutable underwriter;
    address public immutable examiner;
    IPriceFeed public immutable feed;
    uint256 public immutable unitsPerHbar;
    uint256 public immutable maxPriceAge;
    uint256 public immutable minRatioBps;

    mapping(bytes32 => Cover) internal _covers;
    mapping(address => uint256) public owed;
    uint256 public totalOwed;
    uint256 public totalCoverageUsdE8;
    uint256 internal _lock = 1;

    event Deposited(address indexed from, uint256 amount);
    event Issued(bytes32 indexed id, address indexed beneficiary, uint256 coverageUsdE8, uint64 expiry);
    event Paid(bytes32 indexed id, uint256 amount, bytes32 evidence);
    event Credited(bytes32 indexed id, address indexed beneficiary, uint256 amount);
    event Claimed(address indexed beneficiary, uint256 amount);
    event Expired(bytes32 indexed id);
    event Withdrawn(address indexed to, uint256 amount);

    error BadConfig();
    error NotUnderwriter();
    error Reentrancy();
    error BadPrice();
    error StalePrice();
    error UsedId();
    error ZeroCoverage();
    error ZeroBeneficiary();
    error BadExpiry();
    error Undercollateralized();
    error NotLive();
    error BadBreachTime();
    error BadSignature();
    error TooEarly();
    error InsufficientFree();
    error NothingOwed();
    error TransferFailed();

    modifier onlyUnderwriter() {
        if (msg.sender != underwriter) revert NotUnderwriter();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address feed_, address examiner_, uint256 unitsPerHbar_, uint256 maxPriceAge_, uint256 minRatioBps_) {
        if (feed_ == address(0) || examiner_ == address(0) || unitsPerHbar_ == 0 || maxPriceAge_ == 0) revert BadConfig();
        if (minRatioBps_ < BPS || minRatioBps_ > 100 * BPS) revert BadConfig();
        if (IPriceFeed(feed_).decimals() != 8) revert BadConfig();
        underwriter = msg.sender;
        examiner = examiner_;
        feed = IPriceFeed(feed_);
        unitsPerHbar = unitsPerHbar_;
        maxPriceAge = maxPriceAge_;
        minRatioBps = minRatioBps_;
    }

    /// @notice Adds collateral. Anyone may deposit.
    function deposit() external payable {
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice Issues cover; refused unless the vault, after it, still holds the required collateral.
    function issue(bytes32 id, address beneficiary, uint256 coverageUsdE8, uint64 expiry)
        external
        onlyUnderwriter
        nonReentrant
    {
        if (_covers[id].status != NONE) revert UsedId();
        if (coverageUsdE8 == 0) revert ZeroCoverage();
        if (beneficiary == address(0)) revert ZeroBeneficiary();
        if (expiry <= block.timestamp) revert BadExpiry();
        uint256 total = totalCoverageUsdE8 + coverageUsdE8;
        if (_net() < _requiredFor(total, _price())) revert Undercollateralized();
        totalCoverageUsdE8 = total;
        _covers[id] = Cover({
            beneficiary: beneficiary,
            expiry: expiry,
            status: LIVE,
            issuedAt: uint64(block.timestamp),
            coverageUsdE8: coverageUsdE8
        });
        emit Issued(id, beneficiary, coverageUsdE8, expiry);
    }

    /// @notice Pays a live cover against a breach signed by the examiner. Anyone may submit it.
    /// @dev `v` may be 27/28 or a bare recovery id 0/1. If the vault cannot pay the full value, it pays what it
    /// holds (net of credits), reduces the cover by the USD value paid (rounded up) and leaves it live, so the
    /// same signature collects the remainder later, but only until the cover is expired (`expire` releases what
    /// is left); a remainder worth less than one unit is dropped and the cover is marked paid. Nothing payable
    /// reverts and leaves the cover untouched. State changes before the transfer; a push that fails is credited
    /// to `owed` for `claim` or `claimFor`.
    function payout(bytes32 id, bytes32 evidence, uint64 breachedAt, uint8 v, bytes32 r, bytes32 s)
        external
        nonReentrant
    {
        Cover storage c = _covers[id];
        if (c.status != LIVE) revert NotLive();
        if (breachedAt > c.expiry || breachedAt > block.timestamp || breachedAt < c.issuedAt) revert BadBreachTime();
        _verifyBreach(id, evidence, breachedAt, v, r, s);
        _settle(id, c, evidence);
    }

    function _verifyBreach(bytes32 id, bytes32 evidence, uint64 breachedAt, uint8 v, bytes32 r, bytes32 s)
        internal
        view
    {
        bytes32 digest = keccak256(abi.encode(BREACH_TAG, block.chainid, address(this), id, evidence, breachedAt));
        if (_recover(digest, v, r, s) != examiner) revert BadSignature();
    }

    function _settle(bytes32 id, Cover storage c, bytes32 evidence) internal {
        uint256 price = _price();
        uint256 coverage = c.coverageUsdE8;
        uint256 full = (coverage * unitsPerHbar) / price;
        uint256 net = _net();
        uint256 amount = full < net ? full : net;
        if (amount == 0) revert Undercollateralized();

        uint256 consumed = coverage;
        if (amount < full) {
            // USD value of what is paid, rounded up; amount < full keeps it below coverage.
            uint256 paidUsd = (amount * price - 1) / unitsPerHbar + 1;
            uint256 rest = coverage - paidUsd;
            if ((rest * unitsPerHbar) / price > 0) consumed = paidUsd;
        }
        totalCoverageUsdE8 -= consumed;
        if (consumed == coverage) {
            c.coverageUsdE8 = 0;
            c.status = PAID;
        } else {
            c.coverageUsdE8 = coverage - consumed;
        }
        address to = c.beneficiary;
        emit Paid(id, amount, evidence);

        if (!_send(to, amount)) {
            owed[to] += amount;
            totalOwed += amount;
            emit Credited(id, to, amount);
        }
    }

    /// @notice Retires a live cover once a day has passed since its expiry, releasing its collateral.
    function expire(bytes32 id) external nonReentrant {
        Cover storage c = _covers[id];
        if (c.status != LIVE) revert NotLive();
        if (block.timestamp <= uint256(c.expiry) + GRACE) revert TooEarly();
        if (block.timestamp <= uint256(c.expiry) + DEAD_FEED_RELEASE) _price();
        c.status = EXPIRED;
        totalCoverageUsdE8 -= c.coverageUsdE8;
        emit Expired(id);
    }

    /// @notice Sends free collateral (balance - owed - required) to the underwriter.
    /// @dev Always pays the immutable underwriter (the deployer); there is no way to redirect it.
    /// With no live cover nothing is required, and the price is not read.
    function withdraw(uint256 amount) external onlyUnderwriter nonReentrant {
        uint256 net = _net();
        uint256 total = totalCoverageUsdE8;
        uint256 req = total == 0 ? 0 : _requiredFor(total, _price());
        if (net < req || amount > net - req) revert InsufficientFree();
        emit Withdrawn(msg.sender, amount);
        if (!_send(msg.sender, amount)) revert TransferFailed();
    }

    /// @notice Collects payouts that were credited because the push to the caller failed.
    /// @dev A credit to an account that can never receive HBAR stays in the vault for good: it is neither free
    /// collateral nor withdrawable.
    function claim() external nonReentrant {
        _claim(msg.sender);
    }

    /// @notice Sends a beneficiary's credited payouts to that beneficiary. Anyone may call it, so a receiver that
    /// cannot call `claim` (for example one credited by a low-gas payout) still gets paid. All gas is forwarded.
    function claimFor(address beneficiary) external nonReentrant {
        _claim(beneficiary);
    }

    /// @dev State before the push; a failed push reverts, so the credit survives.
    function _claim(address beneficiary) internal {
        uint256 amount = owed[beneficiary];
        if (amount == 0) revert NothingOwed();
        owed[beneficiary] = 0;
        totalOwed -= amount;
        emit Claimed(beneficiary, amount);
        bool ok;
        assembly {
            ok := call(gas(), beneficiary, amount, 0, 0, 0, 0)
        }
        if (!ok) revert TransferFailed();
    }

    /// @notice Collateral needed now for all live cover, in vault units, rounded up.
    function required() external view returns (uint256) {
        return _requiredFor(totalCoverageUsdE8, _price());
    }

    function covers(bytes32 id)
        external
        view
        returns (address beneficiary, uint256 coverageUsdE8, uint64 expiry, uint8 status)
    {
        Cover storage c = _covers[id];
        return (c.beneficiary, c.coverageUsdE8, c.expiry, c.status);
    }

    /// @dev ceil(totalUsdE8 * unitsPerHbar * minRatioBps / (priceE8 * 10000)); one division, rounded up.
    function _requiredFor(uint256 totalUsdE8, uint256 priceE8) internal view returns (uint256) {
        if (totalUsdE8 == 0) return 0;
        uint256 num = totalUsdE8 * unitsPerHbar * minRatioBps;
        uint256 den = priceE8 * BPS;
        return (num - 1) / den + 1;
    }

    /// @dev Balance not already owed to beneficiaries. owed never exceeds balance: credits come out of it.
    function _net() internal view returns (uint256) {
        return address(this).balance - totalOwed;
    }

    function _price() internal view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert BadPrice();
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > maxPriceAge) revert StalePrice();
        return uint256(answer);
    }

    function _recover(bytes32 digest, uint8 v, bytes32 r, bytes32 s) internal pure returns (address) {
        if (v < 27) v += 27;
        if (v != 27 && v != 28) return address(0);
        if (uint256(s) > HALF_N) return address(0);
        return ecrecover(digest, v, r, s);
    }

    /// @dev Plain value transfer that does not copy return data and keeps SEND_RESERVE gas back for bookkeeping.
    function _send(address to, uint256 amount) internal returns (bool ok) {
        uint256 g = gasleft();
        uint256 forward = g > SEND_RESERVE ? g - SEND_RESERVE : 0;
        assembly {
            ok := call(forward, to, amount, 0, 0, 0, 0)
        }
    }
}
