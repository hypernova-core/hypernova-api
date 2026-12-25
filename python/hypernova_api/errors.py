class ApiError(Exception):
    """A failed call. `code` is the server's code, http_<status> when it sent none, or transport or malformed.

    `client_order_id` is the id a failed placement, modify or close carried: get_order with it says whether the order exists.
    """

    def __init__(self, code, detail, status=0, kind="", retry_after=0.0, request_id="", client_order_id=""):
        super().__init__(code, detail)
        self.code, self.detail, self.status = code, detail, status
        self.kind, self.retry_after, self.request_id = kind, retry_after, request_id
        self.client_order_id = client_order_id

    def __str__(self):
        text = f"{self.code}: {self.detail}"
        if self.request_id:
            text += f" (request id {self.request_id})"
        if self.client_order_id:
            hint = " already names another order, so this call did nothing" if self.code == "already_exists" else ": GetOrder says whether it was placed"
            text += f" (order id {self.client_order_id}{hint})"
        return text


def retry_after_seconds(value):
    return float(value) if isinstance(value, str) and value.isdigit() else 0.0
